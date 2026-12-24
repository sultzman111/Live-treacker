require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');

const {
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
  setUserProfilePicture,
  setFriendSharingRule,
  stopLiveSharingWithFriend,
  removeFriendByUid,
  createLocationRequest,
  getPendingRequestsForUser,
  respondToLocationRequest,
  createGuestShare,
  getActiveGuestSession,
  disconnectGuestShare,
  canFriendViewLocation
} = require('./store');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const GUEST_TTL_MINUTES = Number(process.env.GUEST_SHARE_TTL_MINUTES) || 60;
const isVercel = Boolean(process.env.VERCEL);

const PUBLIC_DIR = path.join(__dirname, 'public');
const PROFILE_DIR = isVercel
  ? '/tmp/profiles'
  : path.join(PUBLIC_DIR, 'uploads', 'profiles');

try {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
} catch (err) {
  console.warn('Could not create profile dir:', err.message);
}

app.use(express.json({ limit: '7mb' }));
app.use(express.static(PUBLIC_DIR));
app.use('/uploads/profiles', express.static(PROFILE_DIR));

// Page routes
app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get('/signup', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'signup.html'));
});

app.get('/friends', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'friends.html'));
});

// Authentication middleware
function requireAuth(req, res, next) {
  const authHeader = req.header('authorization') || '';
  const [scheme, token] = authHeader.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({
      error: 'Please sign in first.'
    });
  }

  const user = getSessionUser(token);

  if (!user) {
    return res.status(401).json({
      error: 'Session expired or signed in on another device.'
    });
  }

  req.user = user;
  req.token = token;

  next();
}

// Get the profile picture belonging to a user
function getProfilePictureUrl(uid) {
  for (const ext of ['jpg', 'png', 'webp']) {
    const filename = `${uid}.${ext}`;
    const filepath = path.join(PROFILE_DIR, filename);

    if (fs.existsSync(filepath)) {
      const url = `/uploads/profiles/${filename}`;

      setUserProfilePicture(uid, url);

      return url;
    }
  }

  return null;
}

// AUTH ROUTES

app.post('/api/v1/auth/signup', (req, res) => {
  const { username, password } = req.body || {};

  if (!username || String(username).trim().length < 3) {
    return res.status(400).json({
      error: 'Username must be at least 3 characters.'
    });
  }

  if (!password || String(password).length < 6) {
    return res.status(400).json({
      error: 'Password must be at least 6 characters.'
    });
  }

  try {
    const user = createUser({
      username: String(username),
      password: String(password)
    });

    const token = createSingleDeviceSession(user);

    res.status(201).json({
      token,
      user: {
        uid: user.uid,
        username: user.username,
        passwordHash: user.passwordHash,
        profilePicture: getProfilePictureUrl(user.uid)
      }
    });
  } catch (err) {
    res.status(409).json({
      error: err.message
    });
  }
});

app.post('/api/v1/auth/login', (req, res) => {
  const { username, password, localUser } = req.body || {};

  const normalized = String(username || '').trim().toLowerCase();

  let user = state.usersByUsername.get(normalized);

  if (
    !user &&
    localUser &&
    String(localUser.username || '').trim().toLowerCase() === normalized
  ) {
    user = syncUserFromClient(localUser);
  }

  if (!user || !verifyPassword(String(password || ''), user.passwordHash)) {
    return res.status(401).json({
      error: 'Invalid username or password.'
    });
  }

  const token = createSingleDeviceSession(user);

  res.json({
    token,
    user: {
      uid: user.uid,
      username: user.username,
      passwordHash: user.passwordHash,
      profilePicture: getProfilePictureUrl(user.uid)
    }
  });
});

app.post('/api/v1/auth/logout', requireAuth, (req, res) => {
  revokeSession(req.token);

  res.json({
    loggedOut: true
  });
});

app.get('/api/v1/auth/me', requireAuth, (req, res) => {
  res.json({
    user: {
      uid: req.user.uid,
      username: req.user.username,
      profilePicture: getProfilePictureUrl(req.user.uid)
    }
  });
});

// PROFILE PICTURE UPLOAD

app.post('/api/v1/profile-picture', requireAuth, (req, res) => {
  try {
    const dataUrl = String(req.body?.image || '');

    const match = dataUrl.match(
      /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/
    );

    if (!match) {
      return res.status(400).json({
        error: 'Choose a JPG, PNG or WEBP image.'
      });
    }

    const extension = match[1] === 'jpeg' ? 'jpg' : match[1];

    const imageBuffer = Buffer.from(match[2], 'base64');

    if (!imageBuffer.length || imageBuffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({
        error: 'Image must be 5 MB or smaller.'
      });
    }

    // Validate the actual image file signature.
    const isJpeg =
      imageBuffer[0] === 0xff &&
      imageBuffer[1] === 0xd8 &&
      imageBuffer[2] === 0xff;

    const isPng = imageBuffer
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const isWebp =
      imageBuffer.toString('ascii', 0, 4) === 'RIFF' &&
      imageBuffer.toString('ascii', 8, 12) === 'WEBP';

    if (!(isJpeg || isPng || isWebp)) {
      return res.status(400).json({
        error: 'The selected file is not a valid image.'
      });
    }

    // Remove any previous profile picture.
    for (const ext of ['jpg', 'png', 'webp']) {
      const oldPath = path.join(
        PROFILE_DIR,
        `${req.user.uid}.${ext}`
      );

      if (fs.existsSync(oldPath)) {
        fs.unlinkSync(oldPath);
      }
    }

    const filename = `${req.user.uid}.${extension}`;

    fs.writeFileSync(
      path.join(PROFILE_DIR, filename),
      imageBuffer
    );

    const profilePicture = `/uploads/profiles/${filename}`;

    setUserProfilePicture(req.user.uid, profilePicture);

    res.json({
      profilePicture
    });
  } catch (err) {
    console.error('Profile picture upload error:', err);

    res.status(500).json({
      error: 'Could not save profile picture.'
    });
  }
});

// LOCATION UPDATES

app.post('/api/v1/locations', requireAuth, (req, res) => {
  const {
    latitude,
    longitude,
    accuracyMeters,
    speedMps,
    source
  } = req.body || {};

  const validLat =
    typeof latitude === 'number' &&
    latitude >= -90 &&
    latitude <= 90;

  const validLng =
    typeof longitude === 'number' &&
    longitude >= -180 &&
    longitude <= 180;

  if (!validLat || !validLng) {
    return res.status(400).json({
      error: 'Valid latitude and longitude are required.'
    });
  }

  const allowedSources = new Set([
    'gps',
    'wifi',
    'bluetooth',
    'manual'
  ]);

  const cleanSource = allowedSources.has(source)
    ? source
    : 'gps';

  const prev =
    state.latestLocationByUid.get(req.user.uid) || null;

  const nowMs = Date.now();

  const movement = computeMovementAndEta({
    prevLocation: prev,
    nextLat: latitude,
    nextLng: longitude,
    reportedSpeedMps: speedMps,
    recordedAtMs: nowMs
  });

  const entry = {
    uid: req.user.uid,
    username: req.user.username,
    profilePicture: getProfilePictureUrl(req.user.uid),
    latitude,
    longitude,
    source: cleanSource,
    accuracyMeters:
      typeof accuracyMeters === 'number'
        ? accuracyMeters
        : null,
    speedMps: movement.speedMps,
    moving: movement.moving,
    recordedAt: new Date(nowMs).toISOString()
  };

  state.latestLocationByUid.set(req.user.uid, entry);

  res.status(201).json(entry);
});

// GUEST SHARING

app.post('/api/v1/guest-share', requireAuth, (req, res) => {
  const session = createGuestShare(req.user.uid, GUEST_TTL_MINUTES);

  res.status(201).json(session);
});

app.post('/api/v1/guest-share/disconnect', requireAuth, (req, res) => {
  const code = String(req.body?.code || '')
    .trim()
    .toUpperCase();

  try {
    const session = disconnectGuestShare(code, req.user.uid);

    res.json({
      disconnected: true,
      code: session.code
    });
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

app.get('/api/v1/guest-share/:code', (req, res) => {
  const code = String(req.params.code || '')
    .trim()
    .toUpperCase();

  const session = getActiveGuestSession(code);

  if (!session) {
    return res.status(404).json({
      error: 'Guest connection is disconnected or expired.'
    });
  }

  const loc = state.latestLocationByUid.get(session.ownerUid);

  if (!loc) {
    return res.status(404).json({
      error: 'Host has not shared a location yet.'
    });
  }

  const guestLat = Number(req.query.guestLat);
  const guestLng = Number(req.query.guestLng);

  const hasGuestCoords =
    Number.isFinite(guestLat) &&
    Number.isFinite(guestLng);

  const eta = computeMovementAndEta({
    prevLocation: null,
    nextLat: loc.latitude,
    nextLng: loc.longitude,
    reportedSpeedMps: loc.speedMps,
    recordedAtMs: new Date(loc.recordedAt).getTime(),
    targetLat: hasGuestCoords ? guestLat : null,
    targetLng: hasGuestCoords ? guestLng : null
  });

  res.json({
    ...loc,
    profilePicture: getProfilePictureUrl(session.ownerUid),
    distanceMeters: eta.distanceMeters,
    etaMinutes: eta.etaMinutes
  });
});

// FRIENDS

app.get('/api/v1/friends', requireAuth, (req, res) => {
  const friends = getFriendsForUid(req.user.uid).map((friend) => ({
    ...friend,
    profilePicture: getProfilePictureUrl(friend.uid)
  }));

  res.json({
    myUid: req.user.uid,
    friends,
    requests: getPendingRequestsForUser(req.user.uid)
  });
});

app.post('/api/v1/friends/connect', requireAuth, (req, res) => {
  const friendUid = String(req.body?.friendUid || '')
    .trim()
    .toUpperCase();

  try {
    const friend = connectFriendsByUid(
      req.user.uid,
      friendUid
    );

    res.status(201).json({
      friend: {
        uid: friend.uid,
        username: friend.username,
        liveStatus: 'added'
      },
      friends: getFriendsForUid(req.user.uid).map((item) => ({
        ...item,
        profilePicture: getProfilePictureUrl(item.uid)
      }))
    });
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

app.patch('/api/v1/friends/:friendUid/sharing', requireAuth, (req, res) => {
  const friendUid = String(req.params.friendUid || '')
    .trim()
    .toUpperCase();

  try {
    const rule = setFriendSharingRule(
      req.user.uid,
      friendUid,
      {
        active: req.body?.active,
        autoShareWhenOnline: req.body?.autoShareWhenOnline
      }
    );

    res.json({
      friendUid,
      ...rule,
      friends: getFriendsForUid(req.user.uid)
    });
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

app.post('/api/v1/friends/:friendUid/stop-live', requireAuth, (req, res) => {
  const friendUid = String(req.params.friendUid || '')
    .trim()
    .toUpperCase();

  try {
    const friends = stopLiveSharingWithFriend(
      req.user.uid,
      friendUid
    );

    res.json({
      stopped: true,
      friendUid,
      friends: friends.map((friend) => ({
        ...friend,
        profilePicture: getProfilePictureUrl(friend.uid)
      }))
    });
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

app.delete('/api/v1/friends/:friendUid', requireAuth, (req, res) => {
  const friendUid = String(req.params.friendUid || '')
    .trim()
    .toUpperCase();

  try {
    const friends = removeFriendByUid(
      req.user.uid,
      friendUid
    );

    res.json({
      removed: true,
      friendUid,
      friends: friends.map((friend) => ({
        ...friend,
        profilePicture: getProfilePictureUrl(friend.uid)
      }))
    });
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

app.post('/api/v1/friends/:friendUid/request-location', requireAuth, (req, res) => {
  const friendUid = String(req.params.friendUid || '')
    .trim()
    .toUpperCase();

  try {
    const created = createLocationRequest(
      req.user.uid,
      friendUid
    );

    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

app.post('/api/v1/location-requests/:id/respond', requireAuth, (req, res) => {
  const accept = Boolean(req.body?.accept);

  try {
    const updated = respondToLocationRequest(
      req.params.id,
      req.user.uid,
      accept
    );

    res.json({
      request: updated,
      friends: getFriendsForUid(req.user.uid).map((friend) => ({
        ...friend,
        profilePicture: getProfilePictureUrl(friend.uid)
      }))
    });
  } catch (err) {
    res.status(400).json({
      error: err.message
    });
  }
});

// FRIEND LOCATION LOOKUP

app.get('/api/v1/locations/friend', requireAuth, (req, res) => {
  const friendUid = String(req.query.uid || '')
    .trim()
    .toUpperCase();

  if (!canFriendViewLocation(friendUid, req.user.uid)) {
    return res.status(403).json({
      error: 'That friend has not approved live location sharing yet.'
    });
  }

  const loc = state.latestLocationByUid.get(friendUid);

  if (!loc) {
    return res.status(404).json({
      error: 'No location sent by this friend yet.'
    });
  }

  const myLat = Number(req.query.myLat);
  const myLng = Number(req.query.myLng);

  const hasMyCoords =
    Number.isFinite(myLat) &&
    Number.isFinite(myLng);

  const eta = computeMovementAndEta({
    prevLocation: null,
    nextLat: loc.latitude,
    nextLng: loc.longitude,
    reportedSpeedMps: loc.speedMps,
    recordedAtMs: new Date(loc.recordedAt).getTime(),
    targetLat: hasMyCoords ? myLat : null,
    targetLng: hasMyCoords ? myLng : null
  });

  res.json({
    ...loc,
    profilePicture: getProfilePictureUrl(friendUid),
    distanceMeters: eta.distanceMeters,
    etaMinutes: eta.etaMinutes
  });
});

// START SERVER (local) / EXPORT (Vercel)

if (!isVercel) {
  app.listen(PORT, () => {
    console.log(`Live Map running at http://localhost:${PORT}`);
  });
}

module.exports = app;