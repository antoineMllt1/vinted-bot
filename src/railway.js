// Client minimal de l'API publique de Railway (GraphQL), pour allumer et éteindre les autres bots
// du projet, chacun hébergé dans son propre service Railway.
//
// Authentification : un jeton de PROJET (Projet > Settings > Tokens), envoyé dans l'en-tête
// « Project-Access-Token ». Ce jeton vise un seul environnement (production) : le projet et
// l'environnement se lisent avec la requête projectToken.
//
// Toutes les requêtes GraphQL envoyées par le bot sont dans GQL ci-dessous, et nulle part ailleurs.
// Source : docs.railway.com/integrations/api, pages « Manage Deployments » et « Manage Services ».

export const RAILWAY_API = 'https://backboard.railway.com/graphql/v2';

export const GQL = {
  // « Using a project token » : projet et environnement visés par le jeton.
  context: 'query { projectToken { projectId environmentId } }',
  // « Get a service instance » : le service dans l'environnement, et son dernier déploiement.
  instance: `query serviceInstance($serviceId: String!, $environmentId: String!) {
  serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
    latestDeployment { id status createdAt }
  }
}`,
  // « List deployments » : les derniers déploiements du service, du plus récent au plus ancien.
  deployments: `query deployments($input: DeploymentListInput!, $first: Int) {
  deployments(input: $input, first: $first) {
    edges { node { id status createdAt } }
  }
}`,
  // « Stop a deployment » : arrête un déploiement qui tourne.
  stop: 'mutation deploymentStop($id: String!) { deploymentStop(id: $id) }',
  // « Cancel a deployment » : annule un déploiement encore en construction ou en file d'attente.
  cancel: 'mutation deploymentCancel($id: String!) { deploymentCancel(id: $id) }',
  // « Redeploy a service » : relance le dernier déploiement du service, avec le même code.
  redeployService: `mutation serviceInstanceRedeploy($serviceId: String!, $environmentId: String!) {
  serviceInstanceRedeploy(serviceId: $serviceId, environmentId: $environmentId)
}`,
  // « Trigger a redeploy » : relance un déploiement précis (secours si la précédente est refusée).
  redeploy: 'mutation deploymentRedeploy($id: String!) { deploymentRedeploy(id: $id) { id status } }',
};

// États d'un déploiement (tableau « Deployment statuses » de la doc ; INITIALIZING et REMOVING en plus,
// par prudence). Un état inconnu est affiché tel quel.
const RUNNING = new Set(['SUCCESS', 'SLEEPING']);
const STARTING = new Set(['BUILDING', 'DEPLOYING', 'INITIALIZING', 'QUEUED', 'WAITING']);
const CANCELLABLE = new Set(['BUILDING', 'INITIALIZING', 'QUEUED', 'WAITING']);
const STOPPABLE = new Set(['SUCCESS', 'SLEEPING', 'DEPLOYING', 'CRASHED']);

/**
 * Traduit l'état du dernier déploiement. Arrêté (REMOVED), planté (CRASHED), en échec (FAILED),
 * ignoré (SKIPPED), aucun déploiement ou état inconnu : le service ne tourne pas.
 * @returns {'on'|'off'|'pending'}
 */
export function powerStateOf(status) {
  const s = String(status ?? '').toUpperCase();
  if (RUNNING.has(s)) return 'on';
  if (STARTING.has(s)) return 'pending';
  return 'off';
}

export class RailwayError extends Error {
  /** @param {'auth'|'notFound'|'rate'|'network'|'api'} kind */
  constructor(kind, message) {
    super(message);
    this.name = 'RailwayError';
    this.kind = kind;
  }
}

function classify(httpStatus, messages) {
  const text = messages.join(' ; ');
  if (httpStatus === 401 || httpStatus === 403 || /not authori[sz]ed|unauthori[sz]ed|invalid.*token|token.*invalid|forbidden|authentication/i.test(text)) {
    return new RailwayError('auth', "Railway refuse la clé RAILWAY_TOKEN : il faut un jeton de projet (Projet > Settings > Tokens), environnement production.");
  }
  if (httpStatus === 429 || /rate limit/i.test(text)) return new RailwayError('rate', 'Railway limite les requêtes : réessaie dans un instant.');
  if (httpStatus === 404 || /not found|does not exist|no service/i.test(text)) {
    return new RailwayError('notFound', 'service introuvable dans ce projet : vérifie son numéro dans POWER_SERVICES.');
  }
  return new RailwayError('api', `Railway a répondu ${httpStatus}${text ? ` (${text.slice(0, 200)})` : ''}.`);
}

export class RailwayClient {
  /**
   * @param {object} opts
   * @param {string} opts.token jeton de projet Railway
   */
  constructor({ token, fetchImpl = fetch, timeoutMs = 10_000 }) {
    this.token = String(token ?? '').trim();
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.ctx = null;
  }

  async _gql(query, variables) {
    let res;
    try {
      res = await this.fetchImpl(RAILWAY_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Project-Access-Token': this.token },
        body: JSON.stringify(variables ? { query, variables } : { query }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new RailwayError('network', `Railway ne répond pas (${err.message}).`);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* réponse non JSON */
    }
    // Une erreur GraphQL peut arriver avec un code HTTP 200 : on lit toujours « errors ».
    const errors = Array.isArray(json?.errors) ? json.errors.map((e) => String(e?.message ?? e)) : [];
    if (!res.ok || errors.length) throw classify(res.status, errors);
    return json?.data ?? {};
  }

  /** Projet et environnement du jeton (lus une fois). */
  async context() {
    if (this.ctx) return this.ctx;
    const data = await this._gql(GQL.context);
    const { projectId, environmentId } = data.projectToken ?? {};
    if (!projectId || !environmentId) throw new RailwayError('auth', "RAILWAY_TOKEN n'est pas un jeton de projet : crée-le dans Projet > Settings > Tokens.");
    this.ctx = { projectId, environmentId };
    return this.ctx;
  }

  /**
   * État d'un service : dernier déploiement.
   * @returns {Promise<{state: 'on'|'off'|'pending', status: string, deploymentId: string|null}>}
   */
  async status(serviceId) {
    const { environmentId } = await this.context();
    const data = await this._gql(GQL.instance, { serviceId, environmentId });
    if (!data.serviceInstance) throw new RailwayError('notFound', 'service introuvable dans ce projet : vérifie son numéro dans POWER_SERVICES.');
    const last = data.serviceInstance.latestDeployment ?? null;
    const status = String(last?.status ?? '').toUpperCase();
    return { state: powerStateOf(status), status: status || 'NONE', deploymentId: last?.id ?? null };
  }

  async _recent(serviceId, first = 5) {
    const { projectId, environmentId } = await this.context();
    const data = await this._gql(GQL.deployments, { input: { projectId, serviceId, environmentId }, first });
    return (data.deployments?.edges ?? []).map((e) => e?.node).filter((n) => n?.id);
  }

  /** Éteint le service : arrête le déploiement qui tourne (et annule une construction en cours). */
  async stop(serviceId) {
    const recent = await this._recent(serviceId);
    let acted = 0;
    for (const d of recent) {
      const s = String(d.status ?? '').toUpperCase();
      if (CANCELLABLE.has(s)) {
        await this._gql(GQL.cancel, { id: d.id });
        acted++;
      } else if (STOPPABLE.has(s)) {
        await this._gql(GQL.stop, { id: d.id });
        acted++;
        if (RUNNING.has(s)) break; // les déploiements plus anciens sont déjà remplacés
      }
    }
    return acted;
  }

  /** Rallume le service : relance son dernier déploiement (même code, nouvelle construction). */
  async start(serviceId) {
    const { environmentId } = await this.context();
    try {
      await this._gql(GQL.redeployService, { serviceId, environmentId });
    } catch (err) {
      if (err.kind === 'auth' || err.kind === 'rate' || err.kind === 'network') throw err;
      const [last] = await this._recent(serviceId, 1);
      if (!last) throw err;
      await this._gql(GQL.redeploy, { id: last.id });
    }
  }
}
