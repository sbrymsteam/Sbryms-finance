const {
  applyPushCors,
  authenticateRequest,
  getAdminServices,
  getBearerToken
} = require('./_push-common');

const requestsByUid = new Map();

function canRequestCredentials(uid) {
  const now = Date.now();
  const recentRequests = (requestsByUid.get(uid) || []).filter(timestamp => now - timestamp < 60_000);
  if (recentRequests.length >= 12) {
    requestsByUid.set(uid, recentRequests);
    return false;
  }
  recentRequests.push(now);
  requestsByUid.set(uid, recentRequests);
  return true;
}

module.exports = async function getIceServers(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!applyPushCors(req, res)) {
    res.status(403).json({ error: 'Origin is not allowed.' });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  try {
    const services = getAdminServices();
    const bearerToken = getBearerToken(req);
    const user = await authenticateRequest(req, services.auth);
    if (!user || !bearerToken) {
      res.status(401).json({ error: 'Sign-in is required.' });
      return;
    }
    if (!canRequestCredentials(user.uid)) {
      res.status(429).json({ error: 'Too many relay credential requests. Try again shortly.' });
      return;
    }

    const meteredDomain = String(process.env.METERED_TURN_DOMAIN || '').trim().toLowerCase();
    const meteredApiKey = String(process.env.METERED_TURN_API_KEY || '').trim();
    if (!/^[a-z0-9-]+$/.test(meteredDomain) || !meteredApiKey) {
      res.status(503).json({ error: 'TURN relay is not configured.' });
      return;
    }

    const credentialsUrl = new URL(
      `https://${meteredDomain}.metered.live/api/v1/turn/credentials`
    );
    credentialsUrl.searchParams.set('apiKey', meteredApiKey);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    let response;
    try {
      response = await fetch(credentialsUrl, {
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      console.error('TURN credential provider returned HTTP', response.status);
      res.status(502).json({ error: 'TURN relay credentials are temporarily unavailable.' });
      return;
    }

    const providerResult = await response.json();
    const iceServers = Array.isArray(providerResult)
      ? providerResult
      : providerResult && Array.isArray(providerResult.iceServers)
        ? providerResult.iceServers
        : null;
    if (!iceServers || !iceServers.length) {
      console.error('TURN credential provider returned an invalid ICE server list.');
      res.status(502).json({ error: 'TURN relay credentials are temporarily unavailable.' });
      return;
    }
    res.status(200).json({ iceServers });
  } catch (error) {
    console.error('Could not obtain TURN relay credentials:', error);
    res.status(500).json({ error: 'Could not load call network settings.' });
  }
};
