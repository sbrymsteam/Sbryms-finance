const {
  applyPushCors,
  authenticateRequest,
  getAdminServices,
  getBearerToken
} = require('./_push-common');

const requestsPerMinute = 12;

async function checkAndIncrementUsage(db, uid) {
  const nowMinute = Math.floor(Date.now() / 60_000);
  const usageRef = db.collection('smart_ai_usage').doc(uid);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(usageRef);
    const usage = snapshot.exists ? snapshot.data() : {};
    const count = usage.minute === nowMinute ? Number(usage.count) || 0 : 0;
    if (count >= requestsPerMinute) return false;
    transaction.set(usageRef, { minute: nowMinute, count: count + 1 }, { merge: true });
    return true;
  });
}

module.exports = async function sbrymsSmartAi(req, res) {
  if (!applyPushCors(req, res)) {
    res.status(403).json({ error: 'Origin is not allowed.' });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(503).json({ error: 'SBRYMS Smart AI is not configured yet.' });
    return;
  }

  try {
    const services = getAdminServices();
    const user = await authenticateRequest(req, services.auth);
    if (!user || !getBearerToken(req)) {
      res.status(401).json({ error: 'Sign in to use SBRYMS Smart AI.' });
      return;
    }

    if (!(await checkAndIncrementUsage(services.db, user.uid))) {
      res.status(429).json({ error: 'You reached the short request limit. Try again in a minute.' });
      return;
    }

    const input = req.body && Array.isArray(req.body.messages) ? req.body.messages : [];
    if (!input.length || input.length > 12) {
      res.status(400).json({ error: 'Send between 1 and 12 recent messages.' });
      return;
    }

    const contents = input.slice(-6).map(message => {
      const role = message && message.role === 'assistant' ? 'model' : 'user';
      const text = typeof (message && message.text) === 'string'
        ? message.text.trim().slice(0, 1500)
        : '';
      return { role, parts: [{ text }] };
    }).filter(message => message.parts[0].text);

    if (!contents.length || contents[contents.length - 1].role !== 'user') {
      res.status(400).json({ error: 'A new user message is required.' });
      return;
    }

    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    if (!/^[a-zA-Z0-9._-]+$/.test(model)) {
      res.status(500).json({ error: 'The configured Gemini model name is invalid.' });
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45_000);
    let response;
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{
                text: 'You are SBRYMS Smart AI, a helpful assistant inside the SBRYMS Team Meet app. Reply naturally in the language used by the user, including Bengali when appropriate. Be clear, respectful, and concise. Never claim to be a human or to have checked a real payment, account, or live data unless that information is explicitly provided in this conversation. Do not request passwords, OTPs, payment PINs, or secret credentials.'
              }]
            },
            contents,
            generationConfig: { temperature: 0.65, maxOutputTokens: 512 }
          }),
          signal: controller.signal
        }
      );
    } finally {
      clearTimeout(timeout);
    }

    const result = await response.json();
    if (!response.ok) {
      const upstreamMessage = result && result.error && result.error.message;
      console.error('Gemini request failed:', response.status, upstreamMessage || 'Unknown provider error');
      if (response.status === 429) {
        res.status(429).json({ error: 'Gemini free-tier quota is temporarily unavailable. Please try later.' });
        return;
      }
      if (response.status === 400) {
        res.status(502).json({ error: 'Gemini rejected the request. Check the configured model and API request settings.' });
        return;
      }
      if (response.status === 403) {
        res.status(502).json({ error: 'Gemini API access is blocked for this key or Google Cloud project. Check Gemini API access in Google AI Studio.' });
        return;
      }
      if (response.status === 404) {
        res.status(502).json({ error: 'The configured Gemini model is unavailable. Set GEMINI_MODEL to an active model such as gemini-3.5-flash-lite.' });
        return;
      }
      res.status(502).json({ error: 'Gemini could not answer right now. Please try again later.' });
      return;
    }

    const answer = (result.candidates || [])
      .flatMap(candidate => candidate.content && candidate.content.parts || [])
      .map(part => typeof part.text === 'string' ? part.text : '')
      .join('')
      .trim();
    if (!answer) {
      res.status(502).json({ error: 'Gemini returned an empty response. Please try again.' });
      return;
    }

    res.status(200).json({ reply: answer.slice(0, 12_000), model });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      res.status(504).json({ error: 'Gemini took too long to respond. Please try again.' });
      return;
    }
    console.error('SBRYMS Smart AI request failed:', error);
    res.status(500).json({ error: 'SBRYMS Smart AI is temporarily unavailable.' });
  }
};
