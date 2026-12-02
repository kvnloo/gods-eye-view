"""Refresh the evidence cache locally. Neither the raw cache nor Nexus data goes in dist."""

import os, json, sqlite3, re, subprocess, datetime, collections
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, urlsplit

os.umask(0o077)
root = Path.home() / ".local/share/gev-layers/world"
root.mkdir(exist_ok=True, parents=True, mode=0o700)


def save(name, obj):
    temp = root / (name + ".next")
    temp.write_text(json.dumps(obj, ensure_ascii=False))
    temp.replace(root / name)


def gh(path, *args, optional=False):
    p = subprocess.run(
        ["gh", "api", "-X", "GET", path, *args],
        capture_output=True,
        text=True,
        timeout=40,
    )
    if p.returncode:
        if optional and ("404" in p.stderr or "409" in p.stderr):
            return None
        raise RuntimeError(
            "GitHub read failed: " + path.split("/")[0] + " " + str(p.returncode)
        )
    return json.loads(p.stdout)


def collect():
    by_repo = collections.defaultdict(list)
    items = {}
    for page in range(1, 11):
        result = gh(
            "search/issues",
            "-f",
            "q=is:pr author:kvnloo is:merged is:public -user:kvnloo",
            "-f",
            "per_page=100",
            "-f",
            "page=" + str(page),
            "-f",
            "sort=created",
            "-f",
            "order=desc",
        )
        assert not result["incomplete_results"]
        for row in result["items"]:
            items[row["html_url"]] = row
        if len(items) == result["total_count"]:
            break
    if len(items) != result["total_count"]:
        raise RuntimeError("Incomplete GitHub window; split by date")
    for url, row in items.items():
        slug = row["repository_url"].split("repos/")[1]
        by_repo[slug].append(
            dict(
                url=url,
                title=row["title"],
                merged=row["pull_request"]["merged_at"],
                number=row["number"],
            )
        )
    for prs in by_repo.values():
        prs.sort(key=lambda p: p["merged"], reverse=True)
    print(len(items), "accepted in", len(by_repo), "projects", flush=True)
    save("merges.json", by_repo)

    def check(slug):
        route = "repos/" + slug + "/"
        tag = gh(route + "releases/latest", optional=True)
        if not tag:
            return slug, None
        pr = next(
            (p for p in by_repo[slug] if p["merged"] <= tag["published_at"]), None
        )
        if not pr:
            return slug, None
        sha = gh(route + "pulls/" + str(pr["number"]))["merge_commit_sha"]
        if not sha:
            return slug, None
        ref = quote(tag["tag_name"], safe="")
        match = gh(
            route + "compare/" + sha + "..." + ref + "?per_page=1", optional=True
        )
        if match and match["status"] in ("ahead", "identical"):
            return slug, dict(
                tag=tag["tag_name"],
                release=tag["html_url"],
                url=pr["url"],
                date=tag["published_at"],
                proof="https://github.com/" + slug + "/compare/" + sha + "..." + ref,
            )
        return slug, None

    with ThreadPoolExecutor(3) as pool:
        result = dict(pool.map(check, by_repo))
    save("releases.json", result)
    print(
        "tag ancestry confirmed in",
        sum(bool(t) for t in result.values()),
        "projects",
        flush=True,
    )


def social():
    def accounts(rel):
        return {
            x["login"].lower()
            for batch in gh(
                "users/kvnloo/" + rel + "?per_page=100", "--paginate", "--slurp"
            )
            for x in batch
        }

    mutuals = accounts("followers") & accounts("following")
    db = sqlite3.connect(
        "file:" + str(Path.home() / ".reach-private/nexus/nexus.db") + "?mode=ro",
        uri=True,
    )
    source = {
        "GitHub": mutuals,
        "LinkedIn": {
            s.lower()
            for (s,) in db.execute(
                "select slug from linkedin_connections where slug is not null"
            )
        },
        "X": {
            s
            for (s,) in db.execute(
                "select handle_lower from x_contacts where is_mutual=1"
            )
        },
    }
    cand = collections.defaultdict(set)
    for platform, account, login in db.execute(
        "select i.platform, i.handle_or_url, g.handle_or_url from identities i join identities g using(person_id) where g.platform='github' and i.platform in ('linkedin','x')"
    ):
        name = "X" if platform == "x" else "LinkedIn"
        account = account.rstrip("/").split("/")[-1].lstrip("@").lower()
        login = login.rstrip("/").split("/")[-1].lower()
        if account in source[name] and re.fullmatch("[a-z0-9-]{1,39}", login):
            cand[login].add((name, account))

    def profile(login):
        p = gh("users/" + login, optional=True)
        if not p or not p.get("location") or p["login"].lower() != login:
            return []
        verified = [("GitHub", login)] if login in mutuals else []
        for name, key in cand[login]:
            if name == "X" and (p.get("twitter_username") or "").lower() == key:
                verified.append((name, key))
            if name == "LinkedIn":
                links = gh("users/" + login + "/social_accounts", optional=True) or []
                for link in links:
                    u = urlsplit(link["url"])
                    if (
                        u.hostname in ("www.linkedin.com", "linkedin.com")
                        and u.path.lower().rstrip("/") == "/in/" + key
                    ):
                        verified.append((name, key))
                        break
        return [(n, k, p["location"]) for n, k in verified]

    with ThreadPoolExecutor(3) as pool:
        profiles = [
            rec
            for group in pool.map(profile, sorted(mutuals | set(cand)))
            for rec in group
        ]
    save(
        "graph.json",
        dict(contacts={k: sorted(v) for k, v in source.items()}, profiles=profiles),
    )
    print(
        "connections:",
        {k: len(v) for k, v in source.items()},
        "location declarations:",
        dict(collections.Counter(p[0] for p in profiles)),
        flush=True,
    )


if __name__ == "__main__":
    with ThreadPoolExecutor(2) as pool:
        fs = [pool.submit(f) for f in (social, collect)]
        for f in fs:
            f.result()
    save("asof.json", datetime.datetime.now(datetime.timezone.utc).isoformat())
