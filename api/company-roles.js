const {
  FieldValue,
  applyPushCors,
  authenticateRequest,
  getAdminServices
} = require('./_push-common');

const ADMIN_EMAIL = 'sbrymsteam@gmail.com';
const ROLE_DEFINITIONS = {
  ceo: 'CEO',
  manager: 'Manager',
  hr: 'HR'
};

function normalizedEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function publicMember(uid, data) {
  return {
    uid,
    name: String(data.name || normalizedEmail(data.email).split('@')[0] || 'Member').slice(0, 100),
    photo: typeof data.photo === 'string' ? data.photo.slice(0, 1500) : ''
  };
}

function voterSnapshot(userSnapshot) {
  const voters = {};
  userSnapshot.forEach(document => {
    const data = document.data();
    if (normalizedEmail(data.email) === ADMIN_EMAIL) return;
    voters[document.id] = publicMember(document.id, data);
  });
  return voters;
}

function serializeValue(value) {
  if (value && typeof value.toDate === 'function') return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializeValue(item)]));
  }
  return value;
}

function roleDocument(db, roleKey) {
  return db.collection('company_role_state').doc(roleKey);
}

function resignationDocument(db, roleKey) {
  return db.collection('company_role_resignations').doc(roleKey);
}

function eligibleCandidates(voters, assignments, roleKey) {
  return Object.fromEntries(Object.entries(voters).filter(([uid]) =>
    !Object.entries(assignments).some(([assignedRole, assignedUid]) =>
      assignedRole !== roleKey && assignedUid === uid
    )
  ));
}

function newElection(voters, candidates, round, previousRounds = []) {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    status: 'open',
    round,
    candidates,
    eligibleVoters: voters,
    votes: {},
    rounds: previousRounds,
    startedAt: FieldValue.serverTimestamp()
  };
}

function notificationData(roleName, title, message, status, extra = {}) {
  return {
    to: 'all',
    subject: title,
    title,
    message,
    type: 'company_role_election',
    role: roleName,
    status,
    url: 'community.html#companyRoles',
    read: false,
    createdAt: FieldValue.serverTimestamp(),
    ...extra
  };
}

function summarizeRound(election, completedAt) {
  return {
    round: election.round,
    candidates: election.candidates,
    votes: election.votes,
    completedAt,
    tiedCandidates: []
  };
}

function tallyVotes(votes) {
  const tally = {};
  Object.values(votes || {}).forEach(vote => {
    tally[vote.candidateUid] = (tally[vote.candidateUid] || 0) + 1;
  });
  return tally;
}

function allVotersHaveVoted(election) {
  const voters = Object.keys(election.eligibleVoters || {});
  return voters.length > 0 && voters.every(uid => Boolean(election.votes && election.votes[uid]));
}

function completeElectionIfReady(transaction, targetRef, roleKey, roleName, election, states, assignments) {
  if (!allVotersHaveVoted(election)) return { message: '', notify: false };

  const tally = tallyVotes(election.votes);
  const highest = Math.max(...Object.values(tally));
  const tiedCandidates = Object.keys(election.candidates).filter(uid => (tally[uid] || 0) === highest);
  const completedAt = new Date().toISOString();
  election.rounds = [...(election.rounds || []), {
    ...summarizeRound(election, completedAt),
    tiedCandidates: tiedCandidates.length > 1 ? tiedCandidates : []
  }];
  let message;
  if (tiedCandidates.length > 1) {
    election.status = 'runoff_required';
    election.tiedCandidates = tiedCandidates;
    message = `The round ended in a tie. A runoff is required among ${tiedCandidates.length} tied candidates.`;
  } else {
    const winnerUid = tiedCandidates[0];
    election.status = 'completed';
    election.winnerUid = winnerUid;
    election.completedAt = completedAt;
    transaction.set(targetRef, {
      roleKey,
      role: roleName,
      holder: election.candidates[winnerUid],
      startedAt: FieldValue.serverTimestamp(),
      election,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    message = `${election.candidates[winnerUid].name} was elected ${roleName}.`;
  }

  if (election.status !== 'completed') {
    transaction.set(targetRef, {
      roleKey,
      role: roleName,
      holder: states[roleKey].holder || (assignments[roleKey] && election.eligibleVoters[assignments[roleKey]]
        ? election.eligibleVoters[assignments[roleKey]]
        : null),
      startedAt: states[roleKey].startedAt || null,
      election,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  }
  return { message, notify: true };
}

module.exports = async function companyRoles(req, res) {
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

    const action = String(req.body?.action || '');
    const roleKey = String(req.body?.roleKey || '');
    if (action === 'getState') {
      const [roleSnapshots, resignationSnapshots] = await Promise.all([
        Promise.all(Object.keys(ROLE_DEFINITIONS).map(key => roleDocument(services.db, key).get())),
        Promise.all(Object.keys(ROLE_DEFINITIONS).map(key => resignationDocument(services.db, key).get()))
      ]);
      const roles = {};
      const resignations = {};
      Object.keys(ROLE_DEFINITIONS).forEach((key, index) => {
        if (roleSnapshots[index].exists) roles[key] = serializeValue(roleSnapshots[index].data());
        if (resignationSnapshots[index].exists) resignations[key] = serializeValue(resignationSnapshots[index].data());
      });
      res.status(200).json({ ok: true, roles, resignations });
      return;
    }

    if (!Object.prototype.hasOwnProperty.call(ROLE_DEFINITIONS, roleKey)) {
      throw httpError(400, 'A valid role is required.');
    }

    const db = services.db;
    const usersSnapshot = await db.collection('users').get();
    const voters = voterSnapshot(usersSnapshot);
    const memberEmails = {};
    usersSnapshot.forEach(document => {
      memberEmails[document.id] = normalizedEmail(document.data().email);
    });
    const legacySnapshots = await Promise.all([
      db.collection('company_settings').doc('member_roles').get(),
      ...Object.keys(ROLE_DEFINITIONS).map(key => db.collection('company_role_requests').doc(key).get())
    ]);
    const legacySettings = legacySnapshots[0].exists ? legacySnapshots[0].data() : {};
    const legacyRequests = {};
    Object.keys(ROLE_DEFINITIONS).forEach((key, index) => {
      const snapshot = legacySnapshots[index + 1];
      legacyRequests[key] = snapshot.exists ? snapshot.data() : null;
    });
    const roleRefs = Object.keys(ROLE_DEFINITIONS).map(key => roleDocument(db, key));
    const resignationRefs = Object.keys(ROLE_DEFINITIONS).map(key => resignationDocument(db, key));
    const targetRef = roleDocument(db, roleKey);
    const resignationRef = resignationDocument(db, roleKey);
    const notificationRef = db.collection('notifications').doc();
    const roleName = ROLE_DEFINITIONS[roleKey];

    const result = await db.runTransaction(async transaction => {
      const stateAndResignationSnapshots = await transaction.getAll(...roleRefs, ...resignationRefs);
      const stateSnapshots = stateAndResignationSnapshots.slice(0, roleRefs.length);
      const resignationSnapshots = stateAndResignationSnapshots.slice(roleRefs.length);
      const resignationSnapshot = resignationSnapshots[Object.keys(ROLE_DEFINITIONS).indexOf(roleKey)];
      const assignments = {};
      const states = {};
      const activeElection = stateSnapshots.some(snapshot => {
        const election = snapshot.exists ? snapshot.data().election : null;
        return election && ['open', 'runoff_required'].includes(election.status);
      });
      const activeResignation = resignationSnapshots.some(snapshot =>
        snapshot.exists && snapshot.data().status === 'voting'
      );
      Object.keys(ROLE_DEFINITIONS).forEach((key, index) => {
        const state = stateSnapshots[index].exists ? stateSnapshots[index].data() : {};
        const acceptedRequest = legacyRequests[key];
        const legacyUid = acceptedRequest && acceptedRequest.status === 'Accepted'
          ? String(acceptedRequest.assignedUid || acceptedRequest.memberUid || '')
          : String(legacySettings[`${key}Uid`] || '');
        states[key] = state;
        assignments[key] = stateSnapshots[index].exists ? String(state.holder?.uid || '') : legacyUid;
      });

      if (action === 'assignRole') {
        if (roleKey === 'ceo') {
          throw httpError(403, 'CEO cannot be changed by direct assignment. CEO পদ ভোটের মাধ্যমে নির্ধারিত হবে।');
        }
        if (!assignments.ceo || assignments.ceo !== user.uid) {
          throw httpError(403, 'Only the current CEO can assign or change Manager and HR.');
        }
        const candidateUid = String(req.body?.candidateUid || '');
        if (!candidateUid) throw httpError(400, 'Select a member first.');
        const candidate = candidateUid === user.uid ? null : voters[candidateUid];
        if (!candidate) throw httpError(400, 'The selected member is not valid.');
        const alreadyAssigned = Object.entries(assignments).some(([key, uid]) => key !== roleKey && uid === candidateUid);
        if (alreadyAssigned) throw httpError(409, 'এই সদস্য ইতিমধ্যে অন্য পদে দায়িত্বপ্রাপ্ত।');
        const candidateEmail = memberEmails[candidateUid];
        const candidateName = candidate.name || 'সদস্য';
        transaction.set(targetRef, {
          holder: {
            uid: candidateUid,
            name: candidateName,
            email: candidateEmail,
            photo: candidate.photo || ''
          },
          startedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: normalizedEmail(user.email),
          election: null
        });
        if (resignationSnapshot.exists) transaction.delete(resignationRef);
        transaction.set(notificationRef, {
          ...notificationData(roleName, `${roleName} দায়িত্ব পরিবর্তন`, `${candidateName} এখন ${roleName} পদে দায়িত্বপ্রাপ্ত।`, 'assigned', { roleKey, candidateUid }),
          to: 'all'
        });
        return {
          status: 200,
          message: `${candidateName} এখন ${roleName} পদে নির্বাচিত হয়েছেন।`,
          notification: true
        };
      }

      if (action === 'startElection') {
        if (activeElection || activeResignation) {
          throw httpError(409, 'Another role election or resignation vote is already in progress.');
        }
        if (assignments[roleKey]) {
          throw httpError(409, 'This role is already assigned. The role holder must request resignation before a replacement election.');
        }
        const currentElection = states[roleKey].election;
        if (currentElection && ['open', 'runoff_required'].includes(currentElection.status)) {
          throw httpError(409, 'An election is already in progress for this role.');
        }
        const candidates = eligibleCandidates(voters, assignments, roleKey);
        if (!Object.keys(candidates).length) throw httpError(409, 'There are no eligible candidates.');
        const election = newElection(voters, candidates, 1);
        transaction.set(targetRef, {
          roleKey,
          role: roleName,
          holder: states[roleKey].holder || (assignments[roleKey] && voters[assignments[roleKey]]
            ? voters[assignments[roleKey]]
            : null),
          startedAt: states[roleKey].startedAt || null,
          election,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        transaction.set(notificationRef, notificationData(
          roleName,
          `${roleName} election started`,
          `Voting for ${roleName} is open. Every eligible member may vote once. View the public ballot and results on the Members page.`,
          'open'
        ));
        return { status: 200, message: `${roleName} election started.`, notification: true };
      }

      if (action === 'startRunoff') {
        const election = states[roleKey].election;
        if (!election || election.status !== 'runoff_required' || !Array.isArray(election.tiedCandidates)
          || election.tiedCandidates.length < 2) {
          throw httpError(409, 'A runoff is not currently required for this role.');
        }
        const candidates = Object.fromEntries(election.tiedCandidates
          .filter(uid => voters[uid])
          .map(uid => [uid, voters[uid]]));
        if (Object.keys(candidates).length < 2) {
          throw httpError(409, 'The tied candidates are no longer available.');
        }
        const nextElection = newElection(voters, candidates, election.round + 1, election.rounds || []);
        transaction.set(targetRef, { election: nextElection, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        transaction.set(notificationRef, notificationData(
          roleName,
          `${roleName} runoff started`,
          `The previous ballot ended in a tie. A runoff among the tied candidates is now open.`,
          'open'
        ));
        return { status: 200, message: `${roleName} runoff started.`, notification: true };
      }

      if (action === 'voteElection') {
        const election = states[roleKey].election;
        const candidateUid = String(req.body?.candidateUid || '');
        if (!election || election.status !== 'open') throw httpError(409, 'Voting is not open for this role.');
        if (!election.eligibleVoters?.[user.uid]) throw httpError(403, 'You are not eligible to vote in this election.');
        if (election.votes?.[user.uid]) throw httpError(409, 'You have already voted in this election round.');
        if (election.nominations?.[user.uid]?.status === 'pending') {
          throw httpError(409, 'Your previous nomination is awaiting the candidate response.');
        }
        if (!election.candidates?.[candidateUid]) throw httpError(400, 'Choose an eligible candidate.');
        const voter = election.eligibleVoters[user.uid];
        const candidate = election.candidates[candidateUid];
        const nominationId = `${election.round}-${user.uid}-${Date.now()}`;
        const nomination = {
          id: nominationId,
          voterUid: user.uid,
          voterName: voter.name,
          candidateUid,
          candidateName: candidate.name,
          status: 'pending',
          nominatedAt: new Date().toISOString(),
          respondedAt: '',
          candidateNotificationId: db.collection('notifications').doc().id,
          voterNotificationId: db.collection('notifications').doc().id
        };
        const nominations = { ...(election.nominations || {}), [user.uid]: nomination };
        const nominationHistory = [...(election.nominationHistory || []).filter(item => item.id !== nominationId), nomination];
        const updatedElection = { ...election, nominations, nominationHistory };
        transaction.set(targetRef, {
          roleKey,
          role: roleName,
          holder: states[roleKey].holder || (assignments[roleKey] && voters[assignments[roleKey]]
            ? voters[assignments[roleKey]]
            : null),
          startedAt: states[roleKey].startedAt || null,
          election: updatedElection,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        const candidateEmail = memberEmails[candidateUid];
        const voterEmail = normalizedEmail(user.email);
        const message = `আপনাকে ${voter.name} ${roleName} হওয়ার জন্য সুপারিশ করেছেন। আপনি কি তাঁর পরামর্শে রাজি?`;
        transaction.set(notificationRef, notificationData(
          roleName,
          `${roleName} হওয়ার সুপারিশ`,
          message,
          'pending',
          { roleKey, nominationId, voterUid: user.uid, candidateUid }
        ));
        transaction.set(db.collection('notifications').doc(nomination.voterNotificationId), {
          ...notificationData(roleName, 'আপনার সুপারিশের অবস্থা: অপেক্ষমাণ', `প্রিয় ${voter.name}, ${candidate.name}-কে ${roleName} পদের জন্য আপনার সুপারিশ পাঠানো হয়েছে। তিনি গ্রহণ করলে ভোট গণনা হবে।`, 'pending', {
            roleKey, nominationId, voterUid: user.uid, candidateUid
          }),
          to: voterEmail
        });
        if (candidateEmail) {
          transaction.set(db.collection('notifications').doc(nomination.candidateNotificationId), {
            ...notificationData(roleName, `${voter.name} আপনাকে সুপারিশ করেছেন`, message, 'pending', {
              roleKey, nominationId, voterUid: user.uid, candidateUid
            }),
            to: candidateEmail
          });
        }
        return {
          status: 200,
          message: `${candidate.name}-কে জানানো হয়েছে। তিনি গ্রহণ করলে ভোট গণনা হবে।`,
          notification: true
        };
      }

      if (action === 'respondNomination') {
        const election = states[roleKey].election;
        const voterUid = String(req.body?.voterUid || '');
        const nominationId = String(req.body?.nominationId || '');
        const decision = String(req.body?.decision || '');
        if (!['accepted', 'rejected'].includes(decision) || !voterUid || !nominationId) {
          throw httpError(400, 'A nomination and valid response are required.');
        }
        if (!election || election.status !== 'open') throw httpError(409, 'This election is no longer open.');
        const nomination = election.nominations?.[voterUid];
        if (!nomination || nomination.id !== nominationId || nomination.status !== 'pending') {
          throw httpError(409, 'This nomination is no longer awaiting a response.');
        }
        if (nomination.candidateUid !== user.uid) {
          throw httpError(403, 'Only the recommended candidate can respond to this nomination.');
        }
        const answeredAt = new Date().toISOString();
        const answeredNomination = { ...nomination, status: decision, respondedAt: answeredAt };
        const nominations = { ...(election.nominations || {}), [voterUid]: answeredNomination };
        const nominationHistory = (election.nominationHistory || []).map(item =>
          item.id === nominationId ? answeredNomination : item
        );
        const votes = { ...(election.votes || {}) };
        if (decision === 'accepted') {
          votes[voterUid] = {
            voterUid,
            voterName: nomination.voterName,
            candidateUid: nomination.candidateUid,
            candidateName: nomination.candidateName,
            votedAt: answeredAt,
            nominationId
          };
        }
        const updatedElection = { ...election, nominations, nominationHistory, votes };
        const completion = decision === 'accepted'
          ? completeElectionIfReady(transaction, targetRef, roleKey, roleName, updatedElection, states, assignments)
          : { message: '', notify: false };
        if (!completion.notify) {
          transaction.set(targetRef, {
            roleKey,
            role: roleName,
            holder: states[roleKey].holder || (assignments[roleKey] && voters[assignments[roleKey]]
              ? voters[assignments[roleKey]]
              : null),
            startedAt: states[roleKey].startedAt || null,
            election: updatedElection,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
        }
        const responseMessage = decision === 'accepted'
          ? `প্রিয় ${nomination.voterName}, ${nomination.candidateName} আপনার ${roleName} হওয়ার সুপারিশ গ্রহণ করেছেন। আপনার ভোট গণনা হয়েছে।`
          : `প্রিয় ${nomination.voterName}, ${nomination.candidateName} আপনার ${roleName} হওয়ার সুপারিশ প্রত্যাখ্যান করেছেন। আপনার ভোট গণনা হয়নি।`;
        const voterEmail = memberEmails[voterUid];
        const candidateMessage = decision === 'accepted'
          ? `আপনি ${nomination.voterName}-এর ${roleName} হওয়ার সুপারিশ গ্রহণ করেছেন। ভোট গণনা হয়েছে।`
          : `আপনি ${nomination.voterName}-এর ${roleName} হওয়ার সুপারিশ প্রত্যাখ্যান করেছেন।`;
        if (nomination.candidateNotificationId) {
          transaction.set(db.collection('notifications').doc(nomination.candidateNotificationId), {
            status: decision,
            message: candidateMessage,
            respondedAt: answeredAt,
            read: true
          }, { merge: true });
        }
        if (nomination.voterNotificationId) {
          transaction.set(db.collection('notifications').doc(nomination.voterNotificationId), {
            status: decision,
            message: responseMessage,
            respondedAt: answeredAt
          }, { merge: true });
        }
        transaction.set(notificationRef, notificationData(
          roleName,
          `${roleName} হওয়ার সুপারিশ ${decision === 'accepted' ? 'গৃহীত' : 'প্রত্যাখ্যাত'}`,
          completion.message || responseMessage,
          decision,
          { roleKey, nominationId, voterUid, candidateUid: user.uid }
        ));
        if (voterEmail) {
          transaction.set(db.collection('notifications').doc(), {
            ...notificationData(
              roleName,
              `প্রিয় ${nomination.voterName}, আপনার সুপারিশ ${decision === 'accepted' ? 'গৃহীত' : 'প্রত্যাখ্যাত'}`,
              decision === 'accepted'
                ? `প্রিয় ${nomination.voterName}, ${nomination.candidateName} আপনার ${roleName} হওয়ার সুপারিশ গ্রহণ করেছেন। আপনার ভোট গণনা হয়েছে।`
                : `প্রিয় ${nomination.voterName}, ${nomination.candidateName} আপনার সুপারিশ প্রত্যাখ্যান করেছেন। এই ভোট গণনা হয়নি; অন্য সদস্যকে সুপারিশ করতে পারবেন।`,
              decision,
              { roleKey, nominationId, voterUid, candidateUid: user.uid }
            ),
            to: voterEmail
          });
        }
        return {
          status: 200,
          message: completion.message || (decision === 'accepted'
            ? `${nomination.voterName}'s vote is now counted for ${nomination.candidateName}.`
            : `${nomination.voterName} was notified. This nomination will not count as a vote.`),
          notification: true
        };
      }

      if (action === 'requestResignation') {
        if (activeElection || activeResignation) {
          throw httpError(409, 'A role election or resignation vote is already in progress.');
        }
        if (assignments[roleKey] !== user.uid) {
          throw httpError(403, 'Only the current role holder can request resignation.');
        }
        if (resignationSnapshot.exists && resignationSnapshot.data().status === 'voting') {
          throw httpError(409, 'A resignation vote is already in progress.');
        }
        const eligible = Object.fromEntries(Object.entries(voters).filter(([uid]) => uid !== user.uid));
        if (!Object.keys(eligible).length) throw httpError(409, 'There are no other members to vote on this resignation.');
        const resignation = {
          roleKey,
          role: roleName,
          holder: voters[user.uid],
          status: 'voting',
          eligibleVoters: eligible,
          votes: {},
          voterNotificationIds: {},
          approvalsRequired: Math.floor(Object.keys(eligible).length / 2) + 1,
          requestedAt: FieldValue.serverTimestamp()
        };
        const holderName = voters[user.uid]?.name || 'সদস্য';
        transaction.set(notificationRef, notificationData(
          roleName,
          `${roleName} পদত্যাগ ভোট শুরু`,
          `${holderName} ${roleName} পদ থেকে অব্যাহতি চান। তাঁর সিদ্ধান্তে আপনি কি রাজি?`,
          'pending',
          { roleKey, resignationId: roleKey, holderUid: user.uid, holderName }
        ));
        Object.entries(eligible).forEach(([voterUid, voter]) => {
          const voterEmail = memberEmails[voterUid];
          if (!voterEmail) return;
          const voterNotificationRef = db.collection('notifications').doc();
          resignation.voterNotificationIds[voterUid] = voterNotificationRef.id;
          transaction.set(voterNotificationRef, {
            ...notificationData(
              roleName,
              `${holderName} ${roleName} পদ থেকে অব্যাহতি চান`,
              `প্রিয় ${voter.name}, ${holderName} ${roleName} পদ থেকে অব্যাহতি চাইছেন। আপনি কি তাঁর সিদ্ধান্তে রাজি?`,
              'pending',
              {
                roleKey,
                resignationId: roleKey,
                holderUid: user.uid,
                holderName,
                voterUid
              }
            ),
            to: voterEmail
          });
        });
        transaction.set(resignationRef, resignation);
        return {
          status: 200,
          message: 'পদত্যাগের অনুরোধ সবার কাছে পাঠানো হয়েছে। প্রয়োজনীয় Yes ভোট পেলে নতুন নির্বাচন শুরু হবে।',
          notification: true
        };
      }

      if (action === 'voteResignation') {
        const vote = req.body?.vote === 'approve' || req.body?.vote === 'yes' ? 'approve'
          : req.body?.vote === 'reject' || req.body?.vote === 'no' ? 'reject' : '';
        const resignation = resignationSnapshot.exists ? resignationSnapshot.data() : null;
        if (!resignation || resignation.status !== 'voting') throw httpError(409, 'There is no active resignation vote.');
        if (req.body?.resignationId && String(req.body.resignationId) !== roleKey) {
          throw httpError(409, 'This resignation request is no longer active.');
        }
        if (!resignation.eligibleVoters?.[user.uid]) throw httpError(403, 'The role holder cannot vote on their own resignation.');
        if (resignation.votes?.[user.uid]) throw httpError(409, 'You have already voted on this resignation.');
        if (!vote) throw httpError(400, 'Choose approve or reject.');
        const voter = resignation.eligibleVoters[user.uid];
        const votes = {
          ...(resignation.votes || {}),
          [user.uid]: { voterUid: user.uid, voterName: voter.name, vote, votedAt: new Date().toISOString() }
        };
        const total = Object.keys(resignation.eligibleVoters).length;
        const remaining = total - Object.keys(votes).length;
        const approvals = Object.values(votes).filter(item => item.vote === 'approve').length;
        const updated = { ...resignation, votes };
        let notify = false;
        let message = 'Your resignation vote was recorded.';
        const approved = approvals >= resignation.approvalsRequired;
        const rejected = approvals + remaining < resignation.approvalsRequired;
        if (approved || rejected) {
          updated.status = approved ? 'approved' : 'rejected';
          updated.completedAt = new Date().toISOString();
          updated.approvals = approvals;
          if (approved) {
            const nextCandidates = eligibleCandidates(voters, { ...assignments, [roleKey]: '' }, roleKey);
            if (!Object.keys(nextCandidates).length) throw httpError(409, 'No eligible candidates remain for a replacement election.');
            const nextElection = newElection(voters, nextCandidates, 1);
            transaction.set(targetRef, {
              roleKey,
              role: roleName,
              holder: null,
              startedAt: null,
              election: nextElection,
              updatedAt: FieldValue.serverTimestamp()
            }, { merge: true });
            updated.reElectionStarted = true;
            message = `${roleName} resignation approved by ${approvals} of ${total} members. A new election for this role is open.`;
          } else {
            message = `${roleName} resignation was not approved (${approvals} of ${total} approvals; ${resignation.approvalsRequired} required).`;
          }
          notify = true;
        }
        transaction.set(resignationRef, updated, { merge: true });
        const voterNotificationId = resignation.voterNotificationIds?.[user.uid];
        if (voterNotificationId) {
          transaction.set(db.collection('notifications').doc(voterNotificationId), {
            status: vote === 'approve' ? 'yes' : 'no',
            message: vote === 'approve'
              ? `আপনি ${resignation.holder?.name || 'সদস্য'}-এর ${roleName} পদ থেকে অব্যাহতির পক্ষে Yes ভোট দিয়েছেন।`
              : `আপনি ${resignation.holder?.name || 'সদস্য'}-এর ${roleName} পদ থেকে অব্যাহতির বিপক্ষে No ভোট দিয়েছেন।`,
            respondedAt: votes[user.uid].votedAt,
            read: true
          }, { merge: true });
        }
        const holderEmail = memberEmails[resignation.holder?.uid || ''];
        if (holderEmail) {
          transaction.set(db.collection('notifications').doc(), {
            ...notificationData(
              roleName,
              `${roleName} পদত্যাগ ভোট আপডেট`,
              `প্রিয় ${resignation.holder?.name || 'সদস্য'}, ${voter.name} আপনার পদত্যাগ অনুরোধে ${vote === 'approve' ? 'Yes' : 'No'} ভোট দিয়েছেন。 Yes: ${approvals}/${resignation.approvalsRequired} প্রয়োজন।`,
              updated.status,
              { roleKey, resignationId: roleKey, holderUid: resignation.holder?.uid, voterUid: user.uid, vote }
            ),
            to: holderEmail
          });
        }
        if (notify) {
          const resultMessage = approved
            ? `প্রয়োজনীয় ${approvals}টি Yes ভোট পাওয়া গেছে। ${roleName} পদটি খালি করা হয়েছে এবং নতুন নির্বাচন শুরু হয়েছে।`
            : `পদত্যাগ প্রস্তাব ${approvals}টি Yes ভোট পেয়েছে; ${resignation.approvalsRequired}টি প্রয়োজন ছিল।`;
          transaction.set(notificationRef, notificationData(
            roleName,
            `${roleName} পদত্যাগ ভোটের ফলাফল`,
            resultMessage,
            approved ? 'approved' : 'rejected',
            { roleKey, resignationId: roleKey, holderUid: resignation.holder?.uid }
          ));
        }
        return {
          status: 200,
          message: vote === 'approve'
            ? 'আপনার Yes ভোট দেওয়া হয়েছে।'
            : 'আপনার No ভোট দেওয়া হয়েছে।',
          notification: notify,
          resultMessage: notify ? message : ''
        };
      }

      throw httpError(400, 'Unknown company role action.');
    });

    res.status(result.status).json({ ok: true, message: result.message, notification: result.notification });
  } catch (error) {
    const status = Number(error.status) || 503;
    if (status >= 500) console.error('Company role operation failed:', error.message);
    res.status(status).json({
      error: status >= 500 ? 'The company role service is temporarily unavailable.' : error.message
    });
  }
};
