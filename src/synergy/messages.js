// This separately built page cannot add keys to the default app's hashed
// catalogs. Keep its translations in the opt-in bundle only.
const copy = {
  Algorithmic: ['Algoritmos', 'Algorithmes'],
  'HUM-15 model': ['Modelo HUM-15', 'Modèle HUM-15'],
  'Collective story': ['Relato colectivo', 'Récit collectif'],
  'OSM map only': ['Solo mapa OSM', 'Carte OSM seule'],
  Language: ['Lenguaje', 'Langage'],
  'No testimony': ['Sin testimonio', 'Aucun témoignage'],
  Perception: ['Percepción', 'Perception'],
  'No field report': ['Sin informe local', 'Aucun rapport'],
  'Physical ground': ['Terreno físico', 'Terrain physique'],
  'Synthetic only': ['Solo síntesis', 'Synthèse seule'],
  'Policy pane emitted on this page.': [
    'Panel enviado en esta página.',
    'Panneau transmis sur cette page.',
  ],
  'Enter an issue, GitHub login and full synergy-tasks base SHA.': [
    'Indica la incidencia, el usuario de GitHub y el SHA base completo de synergy-tasks.',
    'Indiquez le ticket, le compte GitHub et le SHA de base complet de synergy-tasks.',
  ],
  'Draft exported. No claim submitted.': [
    'Borrador exportado sin enviar la solicitud.',
    'Brouillon exporté sans envoi de la demande.',
  ],
  'Synergy relief desk': ['Ayuda humanitaria Synergy', 'Secours Synergy'],
  'Toggle desk': ['Alternar panel', 'Afficher ou masquer le panneau'],
  'Cannot verify the HUM-15 data. Relief review is unavailable.': [
    'No se pueden verificar los datos HUM-15. Revisión no disponible.',
    'Données HUM-15 invérifiables. Examen indisponible.',
  ],
  'Simulation only · no field observations': [
    'Simulación sin observaciones de campo',
    'Simulation sans observation de terrain',
  ],
  'p95 unmet need · theater': [
    'p95 de demanda no cubierta · región',
    'p95 des besoins non couverts · région',
  ],
  'Independent roots': ['Raíces independientes', 'Sources indépendantes'],
  Triangulated: ['Triangulado', 'Recoupé'],
  Unconfirmed: ['Sin confirmar', 'Non confirmé'],
  Pin: ['Fijar', 'Épingler'],
  Room: ['Sala', 'Salon'],
  'Offline demo': ['Demo local', 'Démo locale'],
  'Shared tabs': ['Pestañas', 'Onglets partagés'],
  'WebSocket relay': ['Relé WebSocket', 'Relais WebSocket'],
  'Share view': ['Compartir vista', 'Partager la vue'],
  'JEV suggestion': ['Sugerencia JEV', 'Suggestion JEV'],
  'Optional 72 h claim draft': [
    'Borrador opcional de 72 h',
    'Brouillon facultatif de 72 h',
  ],
  'Issue number': ['Incidencia', 'Ticket'],
  'GitHub login': ['Usuario de GitHub', 'Compte GitHub'],
  'Base SHA': ['SHA base', 'SHA de base'],
  'Export task + receipt': [
    'Exportar tarea y recibo',
    'Exporter tâche et reçu',
  ],
  'Send to Civ': ['Enviar a Civ', 'Vers Civ'],
  'Missing cross-layer check': [
    'Falta contrastar los niveles',
    'Recoupement manquant',
  ],
  'Algorithmic echoes only': [
    'Solo ecos algorítmicos',
    'Échos algorithmiques seuls',
  ],
  sites: ['sitios', 'sites'],
  corridors: ['corredores', 'couloirs'],
  connected: ['conectado', 'connecté'],
  connecting: ['conectando', 'connexion'],
  disconnected: ['desconectado', 'déconnecté'],
};
export function deskText(key, locale = document.documentElement.lang) {
  return copy[key]?.[['es', 'fr'].indexOf(locale.split('-')[0])] ?? key;
}
