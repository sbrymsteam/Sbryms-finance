const crypto = require('crypto');
const {
  FieldValue,
  applyPushCors,
  authenticateRequest,
  getAdminServices
} = require('./_push-common');

const REWARDS = [0, 1, 5, 10, 15, 20, 25, 30];
const TIME_ZONE = 'Asia/Dhaka';

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function dhakaDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function daysBetween(first, second) {
  if (!first || !second) return Number.POSITIVE_INFINITY;
  const toUtcDay = value => {
    const [year, month, day] = value.split('-').map(Number);
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toUtcDay(second) - toUtcDay(first)) / 86400000);
}

function publicState(state = {}, today = dhakaDate()) {
  const pending = state.pendingSpin && !state.pendingSpin.claimed
    ? {
      date: String(state.pendingSpin.date || ''),
      points: Number(state.pendingSpin.points) || 0,
      prizeIndex: Number(state.pendingSpin.prizeIndex) || 0
    }
    : null;
  return {
    date: today,
    pointsTotal: Math.max(0, Number(state.pointsTotal) || 0),
    streak: Math.max(0, Number(state.streak) || 0),
    lastSpinDate: String(state.lastSpinDate || ''),
    lastClaimDate: String(state.lastClaimDate || ''),
    pendingSpin: pending,
    canSpin: !pending && state.lastSpinDate !== today
  };
}

module.exports = async function dailyReward(req, res) {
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

  try {
    const services = getAdminServices();
    const user = await authenticateRequest(req, services.auth);
    if (!user) throw httpError(401, 'Sign-in is required.');

    const uid = String(user.uid || '');
    if (!uid) throw httpError(401, 'A verified member account is required.');
    const db = services.db;
    const stateRef = db.collection('daily_reward_state').doc(uid);
    const pointsRef = db.collection('daily_reward_points').doc(uid);
    const action = String(req.body?.action || '');
    const today = dhakaDate();

    if (action === 'getState') {
      const snapshot = await stateRef.get();
      res.status(200).json({ ok: true, state: publicState(snapshot.exists ? snapshot.data() : {}, today) });
      return;
    }

    if (action === 'spin') {
      const prizeIndex = crypto.randomInt(0, REWARDS.length);
      const result = await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(stateRef);
        const state = snapshot.exists ? snapshot.data() || {} : {};
        const view = publicState(state, today);
        if (!view.canSpin) return view;
        const pendingSpin = {
          date: today,
          points: REWARDS[prizeIndex],
          prizeIndex,
          claimed: false,
          spunAt: FieldValue.serverTimestamp()
        };
        transaction.set(stateRef, {
          pointsTotal: view.pointsTotal,
          streak: view.streak,
          lastSpinDate: today,
          lastClaimDate: view.lastClaimDate,
          pendingSpin,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        return publicState({ ...state, lastSpinDate: today, pendingSpin }, today);
      });
      res.status(200).json({ ok: true, state: result });
      return;
    }

    if (action === 'claim') {
      const result = await db.runTransaction(async transaction => {
        const stateSnapshot = await transaction.get(stateRef);
        const state = stateSnapshot.exists ? stateSnapshot.data() || {} : {};
        const pending = state.pendingSpin;
        if (!pending) throw httpError(409, 'Spin the wheel before claiming a reward.');
        if (pending.claimed) return publicState(state, today);

        const pointsTotal = Math.max(0, Number(state.pointsTotal) || 0) + Math.max(0, Number(pending.points) || 0);
        const claimDate = String(pending.date || '');
        const previousClaimDate = String(state.lastClaimDate || '');
        const streak = daysBetween(previousClaimDate, claimDate) === 1
          ? Math.max(0, Number(state.streak) || 0) + 1
          : previousClaimDate === claimDate
            ? Math.max(1, Number(state.streak) || 1)
            : 1;
        const claimedSpin = { ...pending, claimed: true, claimedAt: FieldValue.serverTimestamp() };
        transaction.set(stateRef, {
          pointsTotal,
          streak,
          lastSpinDate: String(state.lastSpinDate || claimDate),
          lastClaimDate: claimDate,
          pendingSpin: claimedSpin,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.set(pointsRef, {
          userId: uid,
          points: pointsTotal,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        return publicState({
          ...state,
          pointsTotal,
          streak,
          lastClaimDate: claimDate,
          pendingSpin: claimedSpin
        }, today);
      });
      res.status(200).json({ ok: true, state: result });
      return;
    }

    throw httpError(400, 'Choose getState, spin, or claim.');
  } catch (error) {
    console.error('Daily reward request failed:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Daily reward could not be processed.' });
  }
};

module.exports._test = { REWARDS, dhakaDate, daysBetween, publicState };
