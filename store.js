
const crypto = require('crypto');

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function generateUid() {
  return `UID-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function generateCode(prefix = 'LOC') {
  return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, key] = storedHash.split(':');
  const keyBuf = Buffer.from(key, 'hex');
  const derived = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function computeMovementAndEta({
  prevLocation,
  nextLat,
  nextLng,
  reportedSpeedMps,
  recordedAtMs,
  targetLat,
  targetLng
}) {
  let speedMps =
    typeof reportedSpeedMps === 'number' &&
    Number.isFinite(reportedSpeedMps) &&
    reportedSpeedMps >= 0
      ? reportedSpeedMps
      : 0;

  if ((!reportedSpeedMps || reportedSpeedMps <= 0) && prevLocation) {
    const dtSec = Math.max(
      (recordedAtMs - new Date(prevLocation.recordedAt).getTime()) / 1000,
      0.1
    );

    const distMoved = haversineMeters(
      prevLocation.latitude,
      prevLocation.longitude,
      nextLat,
      nextLng
    );

    speedMps = distMoved / dtSec;
  }

  const moving = speedMps > 0.6;

  let distanceMeters = null;
  let etaMinutes = null;

  if (
    typeof targetLat === 'number' &&
    typeof targetLng === 'number'
  ) {
    distanceMeters = Math.round(
      haversineMeters(nextLat, nextLng, targetLat, targetLng)
    );

    const effectiveSpeed = moving ? Math.max(speedMps, 1.2) : 4.5;

    etaMinutes = Math.max(
      1,
      Math.round(distanceMeters / effectiveSpeed / 60)
    );
  }

  return {
    speedMps: Number(speedMps.toFixed(2)),
    moving,
    distanceMeters,
    etaMinutes
  };
}

const state = {
  usersByUsername: new Map(),
  usersByUid: new Map(),
  sessions: new Map(),
  friendships: new Set(),

  // key: `${ownerUid}::${friendUid}`
  friendSharing: new Map(),

  locationRequests: new Map(),
  guestSessions: new Map(),
  latestLocationByUid: new Map()
};

function createUser({ username, password }) {
  const normalized = username.trim().toLowerCase();

  if (state.usersByUsername.has(normalized)) {
    throw new Error('Username already exists.');
  }

  let uid = generateUid();

  while (state.usersByUid.has(uid)) {
    uid = generateUid();
  }

  const user = {
    id: `usr_${crypto.randomBytes(6).toString('hex')}`,
    uid,
    username: username.trim(),
    profilePicture: null,
    passwordHash: hashPassword(password),
    activeSessionHash: null,
    online: false,
    createdAt: new Date().toISOString()
  };

  state.usersByUsername.set(normalized, user);
  state.usersByUid.set(uid, user);

  return user;
}

function syncUserFromClient({ uid, username, passwordHash }) {
  if (!uid || !username || !passwordHash) return null;

  const normalized = String(username).trim().toLowerCase();

  const existingByName = state.usersByUsername.get(normalized);

  if (existingByName) return existingByName;

  const existingByUid = state.usersByUid.get(uid);

  if (existingByUid) return existingByUid;

  const user = {
    id: `usr_${crypto.randomBytes(6).toString('hex')}`,
    uid: String(uid).trim().toUpperCase(),
    username: String(username).trim(),
    profilePicture: null,
    passwordHash: String(passwordHash),
    activeSessionHash: null,
    online: false,
    createdAt: new Date().toISOString()
  };

  state.usersByUsername.set(normalized, user);
  state.usersByUid.set(user.uid, user);

  return user;
}

function createSingleDeviceSession(user) {
  if (user.activeSessionHash) {
    state.sessions.delete(user.activeSessionHash);
  }

  const rawToken = generateToken();
  const tokenHash = hashToken(rawToken);

  user.activeSessionHash = tokenHash;
  user.online = true;

  state.sessions.set(tokenHash, {
    uid: user.uid,
    createdAt: new Date().toISOString()
  });

  return rawToken;
}

function getSessionUser(rawToken) {
  if (!rawToken) return null;

  const tokenHash = hashToken(rawToken);
  const session = state.sessions.get(tokenHash);

  if (!session) return null;

  const user = state.usersByUid.get(session.uid);

  if (!user || user.activeSessionHash !== tokenHash) {
    return null;
  }

  return user;
}

function revokeSession(rawToken) {
  if (!rawToken) return;

  const tokenHash = hashToken(rawToken);
  const session = state.sessions.get(tokenHash);

  if (!session) return;

  const user = state.usersByUid.get(session.uid);

  if (user && user.activeSessionHash === tokenHash) {
    user.activeSessionHash = null;
    user.online = false;
  }

  state.sessions.delete(tokenHash);
}

function areFriends(uidA, uidB) {
  return (
    state.friendships.has(`${uidA}::${uidB}`) &&
    state.friendships.has(`${uidB}::${uidA}`)
  );
}

function connectFriendsByUid(uidA, uidB) {
  const userA = state.usersByUid.get(uidA);
  const userB = state.usersByUid.get(uidB);

  if (!userA || !userB) {
    throw new Error('Friend UID not found.');
  }

  if (uidA === uidB) {
    throw new Error('You cannot add your own UID.');
  }

  state.friendships.add(`${uidA}::${uidB}`);
  state.friendships.add(`${uidB}::${uidA}`);

  if (!state.friendSharing.has(`${uidA}::${uidB}`)) {
    state.friendSharing.set(`${uidA}::${uidB}`, {
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    });
  }

  if (!state.friendSharing.has(`${uidB}::${uidA}`)) {
    state.friendSharing.set(`${uidB}::${uidA}`, {
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    });
  }

  return userB;
}

function getFriendsForUid(uid) {
  const list = [];

  for (const pair of state.friendships) {
    const [a, b] = pair.split('::');

    if (a !== uid || !areFriends(a, b)) continue;

    const friend = state.usersByUid.get(b);

    if (!friend) continue;

    const myRule =
      state.friendSharing.get(`${uid}::${friend.uid}`) || {
        active: false,
        autoShareWhenOnline: false,
        liveStatus: 'added'
      };

    const theirRule =
      state.friendSharing.get(`${friend.uid}::${uid}`) || {
        active: false,
        autoShareWhenOnline: false,
        liveStatus: 'added'
      };

    list.push({
      uid: friend.uid,
      username: friend.username,
      profilePicture: friend.profilePicture || null,
      online: friend.online,
      liveStatus: myRule.liveStatus || 'added',
      sharingToThem: Boolean(myRule.active),
      autoShareToThem: Boolean(myRule.autoShareWhenOnline),
      theyShareWithMe: Boolean(
        theirRule.active ||
        (theirRule.autoShareWhenOnline && friend.online)
      )
    });
  }

  return list;
}

function stopLiveSharingWithFriend(ownerUid, friendUid) {
  if (!areFriends(ownerUid, friendUid)) {
    throw new Error('These users are not friends.');
  }

  for (const key of [
    `${ownerUid}::${friendUid}`,
    `${friendUid}::${ownerUid}`
  ]) {
    const current = state.friendSharing.get(key) || {};

    state.friendSharing.set(key, {
      ...current,
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    });
  }

  return getFriendsForUid(ownerUid);
}

function removeFriendByUid(ownerUid, friendUid) {
  if (!areFriends(ownerUid, friendUid)) {
    throw new Error('Friend not found.');
  }

  state.friendships.delete(`${ownerUid}::${friendUid}`);
  state.friendships.delete(`${friendUid}::${ownerUid}`);

  state.friendSharing.delete(`${ownerUid}::${friendUid}`);
  state.friendSharing.delete(`${friendUid}::${ownerUid}`);

  for (const request of state.locationRequests.values()) {
    if (
      (request.requesterUid === ownerUid &&
        request.targetUid === friendUid) ||
      (request.requesterUid === friendUid &&
        request.targetUid === ownerUid)
    ) {
      if (request.status === 'pending') {
        request.status = 'declined';
      }
    }
  }

  return getFriendsForUid(ownerUid);
}

function setUserProfilePicture(uid, profilePicture) {
  const user = state.usersByUid.get(uid);

  if (!user) {
    throw new Error('User not found.');
  }

  user.profilePicture = profilePicture || null;

  return user.profilePicture;
}

function setFriendSharingRule(
  ownerUid,
  friendUid,
  { active, autoShareWhenOnline }
) {
  if (!areFriends(ownerUid, friendUid)) {
    throw new Error('Add this user as a friend first.');
  }

  const current =
    state.friendSharing.get(`${ownerUid}::${friendUid}`) || {
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    };

  const nextActive =
    typeof active === 'boolean' ? active : current.active;

  const nextAuto =
    typeof autoShareWhenOnline === 'boolean'
      ? autoShareWhenOnline
      : current.autoShareWhenOnline;

  const updated = {
    active: nextActive,
    autoShareWhenOnline: nextAuto,
    liveStatus:
      nextActive || nextAuto ? 'live' : 'added'
  };

  state.friendSharing.set(
    `${ownerUid}::${friendUid}`,
    updated
  );

  return updated;
}

function createLocationRequest(requesterUid, targetUid) {
  if (!areFriends(requesterUid, targetUid)) {
    throw new Error('Add them by UID as a friend first.');
  }

  const reqRule =
    state.friendSharing.get(`${requesterUid}::${targetUid}`) || {
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    };

  state.friendSharing.set(
    `${requesterUid}::${targetUid}`,
    {
      ...reqRule,
      liveStatus: 'pending'
    }
  );

  const id = `req_${crypto.randomBytes(4).toString('hex')}`;

  const reqObj = {
    id,
    requesterUid,
    targetUid,
    status: 'pending',
    createdAt: new Date().toISOString()
  };

  state.locationRequests.set(id, reqObj);

  return reqObj;
}

function getPendingRequestsForUser(targetUid) {
  const results = [];

  for (const reqObj of state.locationRequests.values()) {
    if (
      reqObj.targetUid === targetUid &&
      reqObj.status === 'pending'
    ) {
      const requester = state.usersByUid.get(
        reqObj.requesterUid
      );

      results.push({
        id: reqObj.id,
        requesterUid: reqObj.requesterUid,
        requesterUsername: requester
          ? requester.username
          : reqObj.requesterUid,
        createdAt: reqObj.createdAt
      });
    }
  }

  return results;
}

function respondToLocationRequest(
  requestId,
  targetUid,
  accept
) {
  const reqObj = state.locationRequests.get(requestId);

  if (!reqObj || reqObj.targetUid !== targetUid) {
    throw new Error('Location request not found.');
  }

  reqObj.status = accept ? 'accepted' : 'declined';

  const targetRule =
    state.friendSharing.get(
      `${targetUid}::${reqObj.requesterUid}`
    ) || {
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    };

  const requesterRule =
    state.friendSharing.get(
      `${reqObj.requesterUid}::${targetUid}`
    ) || {
      active: false,
      autoShareWhenOnline: false,
      liveStatus: 'added'
    };

  if (accept) {
    state.friendSharing.set(
      `${targetUid}::${reqObj.requesterUid}`,
      {
        ...targetRule,
        active: true,
        liveStatus: 'live'
      }
    );

    state.friendSharing.set(
      `${reqObj.requesterUid}::${targetUid}`,
      {
        ...requesterRule,
        active: true,
        liveStatus: 'live'
      }
    );
  } else {
    state.friendSharing.set(
      `${reqObj.requesterUid}::${targetUid}`,
      {
        ...requesterRule,
        liveStatus: 'added'
      }
    );
  }

  return reqObj;
}

function createGuestShare(ownerUid, ttlMinutes = 60) {
  let code = generateCode('GST');

  while (state.guestSessions.has(code)) {
    code = generateCode('GST');
  }

  const session = {
    code,
    ownerUid,
    connected: true,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(
      Date.now() + ttlMinutes * 60 * 1000
    ).toISOString()
  };

  state.guestSessions.set(code, session);

  return session;
}

function getActiveGuestSession(code) {
  const session = state.guestSessions.get(code);

  if (!session || !session.connected) return null;

  if (
    new Date(session.expiresAt).getTime() < Date.now()
  ) {
    session.connected = false;
    return null;
  }

  return session;
}

function disconnectGuestShare(code, ownerUid) {
  const session = state.guestSessions.get(code);

  if (!session || session.ownerUid !== ownerUid) {
    throw new Error('Guest session not found.');
  }

  session.connected = false;

  return session;
}

function canFriendViewLocation(ownerUid, viewerUid) {
  if (ownerUid === viewerUid) return true;

  if (!areFriends(ownerUid, viewerUid)) return false;

  const owner = state.usersByUid.get(ownerUid);
  const rule = state.friendSharing.get(
    `${ownerUid}::${viewerUid}`
  );

  if (!rule) return false;

  return Boolean(
    rule.active ||
    (rule.autoShareWhenOnline && owner?.online)
  );
}

module.exports = {
  state,
  computeMovementAndEta,
  createUser,
  syncUserFromClient,
  verifyPassword,
  createSingleDeviceSession,
  getSessionUser,
  revokeSession,
  connectFriendsByUid,
  getFriendsForUid,
  stopLiveSharingWithFriend,
  removeFriendByUid,
  setUserProfilePicture,
  setFriendSharingRule,
  createLocationRequest,
  getPendingRequestsForUser,
  respondToLocationRequest,
  createGuestShare,
  getActiveGuestSession,
  disconnectGuestShare,
  canFriendViewLocation
};
