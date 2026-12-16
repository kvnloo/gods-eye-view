/** Every layer constructor the application catalog builds with, in one chunk the entry loads on demand. */
import { createWeatherClock } from '../layers/weather/clock.js';
import { NEWS_LAYER_ID } from '../layers/news/model.js';
import { createWeatherLayer } from '../layers/weather/index.js';
import { createCyclonesLayer } from '../layers/cyclones/index.js';
import { createWindLayer } from '../layers/wind/index.js';
import { layerPlacement } from '../data/placementProvider.js';
import { createMilitaryRegistry } from '../layers/aircraft/classification.js';
import { createApplicationFlights } from './layers/flights.js';
import { createApplicationMilitary } from './layers/militaryFlights.js';
import { createApplicationVessels } from './layers/aisLiveVessels.js';
import { createApplicationCctv } from './layers/cctv.js';
import { createApplicationRadio } from './layers/radio.js';
import { createApplicationTraffic } from './layers/traffic.js';
import { createApplicationBikeshare } from './layers/bikeshare.js';
import { createApplicationDirections } from './layers/directions.js';
import { createApplicationRecentImagery } from './layers/recentImagery.js';
import { createOsmPlacesLayer } from '../layers/osmPlaces/index.js';
import { createApplicationTransit } from './layers/transit.js';
import { createApplicationRail } from './layers/rail.js';
import { createApplicationInstallations } from './layers/militaryInstallations.js';
import { createApplicationSatellites } from './layers/satellites.js';
import { createApplicationLaunches } from './layers/rocketLaunches.js';
import { createApplicationAlpr } from './layers/alprCameras.js';
import { createApplicationLocalAdsb } from './layers/localAdsb.js';
import { createApplicationAwareness } from './layers/militaryAwareness.js';
import { createApplicationFirms } from './layers/firms.js';
import { createApplicationEarthquakes } from './layers/earthquakes.js';
import { createApplicationAirQuality } from './layers/airQuality.js';
import { createApplicationFirePerimeters } from './layers/perimeters.js';
import { createGnssIntegrityLayer } from '../layers/gnss/index.js';
import { createApplicationGhostMaps } from './layers/ghostMaps.js';
import { createApplicationShipwrecks } from './layers/shipwrecks.js';
import { createApplicationDroneAirspace } from './layers/droneAirspace.js';
import { createNewsLayer } from '../layers/news/index.js';
import { CONTEXT_SHOW_VIEW_EVENT } from '../ui/contextEvents.js';
import { useHazardSources } from '../ui/hazardSources.js';
import * as context from '../data/contextStore.js';
import { overlayHost } from './layers/overlayHost.js';
import { createApplicationWildlifeSightings } from './layers/wildlifeSightings.js';
import { createApplicationCables } from './layers/submarineCables.js';
import { createOsmOverlayLayers } from '../data/osmOverlays.js';
import { createApplicationStreetLevel } from './layers/streetLevel.js';
import { createInfrastructureLayers } from '../data/infrastructure.js';
import { localGeoJsonServices } from './localGeojsonServices.js';
import { createBhoteKoshiEventLayer } from '../data/bhoteKoshiEvent.js';
import { createBhoteKoshiLocatorLayer } from '../data/bhoteKoshiLocator.js';

export const layerModules = Object.freeze({
  createWeatherClock,
  NEWS_LAYER_ID,
  createWeatherLayer,
  createCyclonesLayer,
  createWindLayer,
  layerPlacement,
  createMilitaryRegistry,
  createApplicationFlights,
  createApplicationMilitary,
  createApplicationVessels,
  createApplicationCctv,
  createApplicationRadio,
  createApplicationTraffic,
  createApplicationBikeshare,
  createApplicationDirections,
  createApplicationRecentImagery,
  createOsmPlacesLayer,
  createApplicationTransit,
  createApplicationRail,
  createApplicationInstallations,
  createApplicationSatellites,
  createApplicationLaunches,
  createApplicationAlpr,
  createApplicationLocalAdsb,
  createApplicationAwareness,
  createApplicationFirms,
  createApplicationEarthquakes,
  createApplicationAirQuality,
  createApplicationFirePerimeters,
  createGnssIntegrityLayer,
  createApplicationGhostMaps,
  createApplicationShipwrecks,
  createApplicationDroneAirspace,
  createNewsLayer,
  CONTEXT_SHOW_VIEW_EVENT,
  useHazardSources,
  context,
  overlayHost,
  createApplicationWildlifeSightings,
  createApplicationCables,
  createOsmOverlayLayers,
  createApplicationStreetLevel,
  createInfrastructureLayers,
  localGeoJsonServices,
  createBhoteKoshiEventLayer,
  createBhoteKoshiLocatorLayer,
});
