
const MAX_ZOOM = 19;
const MAX_AUTO_ACCURACY_METERS = 600;

const map = L.map('map', {
  zoomControl: false,
  maxZoom: MAX_ZOOM
}).setView([8.4799, 4.5418], 16);

L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: MAX_ZOOM,
  attribution: '&copy; OpenStreetMap contributors'
}).addTo(map);

const guestNav = document.getElementById('guestNav');
const userNav = document.getElementById('userNav');
const statusPill = document.getElementById('statusPill');

const sharePanel = document.getElementById('sharePanel');
const locatePanel = document.getElementById('locatePanel');
const friendsPanel = document.getElementById('friendsPanel');
const profilePanel = document.getElementById('profilePanel');
const allPanels = [sharePanel, locatePanel, friendsPanel, profilePanel].filter(Boolean);

let token = localStorage.getItem('sessionToken') || null;
let currentUser = null;
let myMarker = null;
let myAccuracyCircle = null;
let targetMarker = null;
let routeLine = null;
let watchId = null;

let myCoords = null;
let activeGuestCode = null;
let trackedFriendUid = null;
let trackedGuestCode = null;

let targetCurrent = null;
let targetGoal = null;

// Theme setup
if (localStorage.getItem('theme') === 'light') {
  document.body.classList.add('light-theme');
}
document.querySelectorAll('.themeToggleBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.body.classList.toggle('light-theme');
    localStorage.setItem(
      'theme',
      document.body.classList.contains('light-theme') ? 'light' : 'dark'
    );
  });
});

function setStatus(text) {
  if (statusPill) statusPill.textContent = text;
}

function togglePanel(panel) {
  if (!panel) return;
  const wasHidden = panel.classList.contains('hidden');
  allPanels.forEach((p) => p.classList.add('hidden'));
  if (wasHidden) panel.classList.remove('hidden');
}

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.getElementById(btn.dataset.close)?.classList.add('hidden');
  });
});

function updateMyPositionOnMap(lat, lng, accuracy, { recenter = false } = {}) {
  myCoords = { lat, lng };
  const label = currentUser ? `${currentUser.username} (You)` : 'Your current location';
  const accText = typeof accuracy === 'number' ? ` (±${Math.round(accuracy)}m)` : ' (manual pin)';

  if (!myMarker) {
    myMarker = L.circleMarker([lat, lng], {
      radius: 9,
      color: '#ffffff',
      weight: 2,
      fillColor: '#2563eb',
      fillOpacity: 0.95
    }).addTo(map);
    map.setView([lat, lng], MAX_ZOOM);
  } else {
    myMarker.setLatLng([lat, lng]);
    if (recenter) map.setView([lat, lng], MAX_ZOOM);
  }
  myMarker.bindPopup(`${label}${accText}`);

  if (typeof accuracy === 'number') {
    if (!myAccuracyCircle) {
      myAccuracyCircle = L.circle([lat, lng], {
        radius: accuracy,
        color: '#2563eb',
        fillColor: '#2563eb',
        fillOpacity: 0.14,
        weight: 1
      }).addTo(map);
    } else {
      myAccuracyCircle.setLatLng([lat, lng]);
      myAccuracyCircle.setRadius(accuracy);
    }
  }

  redrawBlueLine();
}

function updateTargetMarker(lat, lng, popupText, profilePicture = null) {
  if (!targetGoal) {
    targetCurrent = { lat, lng };
    targetGoal = { lat, lng };
  } else {
    targetGoal = { lat, lng };
  }

  const avatarUrl = profilePicture || '/default-avatar.svg';
  const icon = L.divIcon({
    className: 'live-friend-avatar-marker',
    html: `<div style="width:48px;height:48px;border-radius:50%;padding:3px;background:#0d9488;border:2px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,.35);overflow:hidden"><img src="${avatarUrl}" alt="Friend profile" style="width:100%;height:100%;border-radius:50%;object-fit:cover;display:block" onerror="this.src='/default-avatar.svg'"></div>`,
    iconSize: [48, 48],
    iconAnchor: [24, 24],
    popupAnchor: [0, -24]
  });

  if (!targetMarker) {
    targetMarker = L.marker([lat, lng], { icon }).addTo(map);
  } else {
    targetMarker.setIcon(icon);
    targetMarker.setLatLng([lat, lng]);
  }
  targetMarker.bindPopup(popupText);
}

function redrawBlueLine() {
  if (!myCoords || !targetCurrent) return;
  const points = [
    [myCoords.lat, myCoords.lng],
    [targetCurrent.lat, targetCurrent.lng]
  ];
  if (!routeLine) {
    routeLine = L.polyline(points, {
      color: '#2563eb',
      weight: 4,
      opacity: 0.85
    }).addTo(map);
  } else {
    routeLine.setLatLngs(points);
  }
}

function clearTargetTracking() {
  trackedFriendUid = null;
  trackedGuestCode = null;
  targetCurrent = null;
  targetGoal = null;
  if (targetMarker) {
    map.removeLayer(targetMarker);
    targetMarker = null;
  }
  if (routeLine) {
    map.removeLayer(routeLine);
    routeLine = null;
  }
  document.getElementById('stopTrackingTargetBtn')?.classList.add('hidden');
}

async function sendLocationToServer(lat, lng, accuracy, speedMps, source = 'gps') {
  if (!token || !currentUser) return;
  try {
    await fetch('/api/v1/locations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        latitude: lat,
        longitude: lng,
        accuracyMeters: typeof accuracy === 'number' ? Math.round(accuracy) : null,
        speedMps: typeof speedMps === 'number' ? speedMps : null,
        source
      })
    });
  } catch (_) {}
}

// Manual pin fallback on map click
map.on('click', async (e) => {
  const { lat, lng } = e.latlng;
  updateMyPositionOnMap(lat, lng, 5, { recenter: false });
  setStatus(`Manual pin set: ${lat.toFixed(5)}, ${lng.toFixed(5)}`);
  await sendLocationToServer(lat, lng, 5, 0, 'manual');
});

function startMyGps() {
  if (!navigator.geolocation) {
    setStatus('Geolocation not supported. Click the map to set your pin.');
    return;
  }

  watchId = navigator.geolocation.watchPosition(
    async (pos) => {
      const { latitude, longitude, accuracy, speed } = pos.coords;
      if (typeof accuracy === 'number' && accuracy > MAX_AUTO_ACCURACY_METERS) {
        setStatus(`Ignoring rough fix (±${Math.round(accuracy)}m). Click map to pin manually.`);
        return;
      }
      updateMyPositionOnMap(latitude, longitude, accuracy);
      setStatus(`Location active (±${Math.round(accuracy)}m)`);
      await sendLocationToServer(latitude, longitude, accuracy, speed, 'gps');
    },
    (err) => setStatus(`GPS note: ${err.message}. Click map to pin manually.`),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  if (res.status === 401 && url !== '/api/v1/auth/login') {
    token = null;
    currentUser = null;
    localStorage.removeItem('sessionToken');
    localStorage.removeItem('currentUser');
    guestNav?.classList.remove('hidden');
    userNav?.classList.add('hidden');
    allPanels.forEach((p) => p.classList.add('hidden'));
    setStatus(data.error || 'Signed out.');
    throw new Error(data.error || 'Unauthorized');
  }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// Navigation buttons
document.getElementById('locateMeBtn')?.addEventListener('click', () => {
  allPanels.forEach((p) => p.classList.add('hidden'));
  if (myCoords) map.setView([myCoords.lat, myCoords.lng], MAX_ZOOM);
});
document.getElementById('sharePanelBtn')?.addEventListener('click', () => togglePanel(sharePanel));
document.getElementById('friendsPanelBtn')?.addEventListener('click', () => {
  window.location.href = '/friends';
});
document.getElementById('locateCodePanelBtn')?.addEventListener('click', () => togglePanel(locatePanel));
document.getElementById('profilePanelBtn')?.addEventListener('click', () => togglePanel(profilePanel));

// Guest session share & disconnect
document.getElementById('startGuestBtn')?.addEventListener('click', async () => {
  try {
    const data = await apiFetch('/api/v1/guest-share', { method: 'POST' });
    activeGuestCode = data.code;
    document.getElementById('guestCodeText').textContent = data.code;
    document.getElementById('disconnectGuestBtn').disabled = false;
    setStatus(`Guest connected with code ${data.code}`);
  } catch (err) {
    setStatus(err.message);
  }
});

document.getElementById('disconnectGuestBtn')?.addEventListener('click', async () => {
  if (!activeGuestCode) return;
  try {
    await apiFetch('/api/v1/guest-share/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: activeGuestCode })
    });
    setStatus(`Disconnected guest session ${activeGuestCode}`);
    activeGuestCode = null;
    document.getElementById('guestCodeText').textContent = 'Disconnected';
    document.getElementById('disconnectGuestBtn').disabled = true;
  } catch (err) {
    setStatus(err.message);
  }
});

document.getElementById('copyGuestCodeBtn')?.addEventListener('click', async () => {
  if (!activeGuestCode) return;
  await navigator.clipboard.writeText(activeGuestCode).catch(() => {});
  setStatus(`Copied guest code: ${activeGuestCode}`);
});

// Locate by guest code
document.getElementById('locateByCodeBtn')?.addEventListener('click', async () => {
  const code = document.getElementById('locateCodeInput').value.trim().toUpperCase();
  if (!code) return;
  clearTargetTracking();
  if (code.startsWith('GST-')) {
    trackedGuestCode = code;
  }
  document.getElementById('stopTrackingTargetBtn')?.classList.remove('hidden');
  await pollTrackedTargetOnce(code);
});

document.getElementById('stopTrackingTargetBtn')?.addEventListener('click', () => {
  clearTargetTracking();
  setStatus('Stopped tracking.');
});

// Optional in-map Friends panel support
document.getElementById('copyUidBtn')?.addEventListener('click', async () => {
  if (!currentUser) return;
  await navigator.clipboard.writeText(currentUser.uid).catch(() => {});
  setStatus(`Copied your UID: ${currentUser.uid}`);
});

document.getElementById('addFriendBtn')?.addEventListener('click', async () => {
  const input = document.getElementById('friendUidInput');
  const friendUid = input ? input.value.trim().toUpperCase() : '';
  if (!friendUid) return;
  try {
    const data = await apiFetch('/api/v1/friends/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendUid })
    });
    if (input) input.value = '';
    renderFriends(data.friends || []);
    setStatus(`Saved ${data.friend.username} as a friend. Send a live request when ready.`);
  } catch (err) {
    setStatus(err.message);
  }
});

async function loadFriends() {
  if (!document.getElementById('friendsList')) return;
  try {
    const data = await apiFetch('/api/v1/friends');
    renderRequests(data.requests || []);
    renderFriends(data.friends || []);
  } catch (_) {}
}

function renderRequests(requests) {
  const box = document.getElementById('requestsBox');
  const list = document.getElementById('requestsList');
  if (!box || !list) return;
  list.innerHTML = '';

  if (!requests.length) {
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  for (const r of requests) {
    const card = document.createElement('div');
    card.className = 'friend-card';
    card.innerHTML = `<div><strong>${r.requesterUsername}</strong> asked to go live</div>`;

    const row = document.createElement('div');
    row.className = 'friend-controls';

    const yesBtn = document.createElement('button');
    yesBtn.className = 'primary';
    yesBtn.textContent = 'Yes';
    yesBtn.onclick = async () => {
      const data = await apiFetch(`/api/v1/location-requests/${encodeURIComponent(r.id)}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept: true })
      });
      renderFriends(data.friends || []);
      loadFriends();
      setStatus(`Live location connected with ${r.requesterUsername}.`);
    };

    const noBtn = document.createElement('button');
    noBtn.className = 'danger';
    noBtn.textContent = 'No';
    noBtn.onclick = async () => {
      await apiFetch(`/api/v1/location-requests/${encodeURIComponent(r.id)}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accept: false })
      });
      loadFriends();
      setStatus(`Declined request from ${r.requesterUsername}.`);
    };

    row.append(yesBtn, noBtn);
    card.appendChild(row);
    list.appendChild(card);
  }
}

function renderFriends(friends) {
  const wrap = document.getElementById('friendsList');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!friends.length) {
    wrap.innerHTML = '<p class="muted">No saved friends yet.</p>';
    return;
  }

  for (const f of friends) {
    const card = document.createElement('div');
    card.className = 'friend-card';

    const statusBadge =
      f.liveStatus === 'live' || f.sharingToThem
        ? 'Live Connected'
        : f.liveStatus === 'pending'
          ? 'Waiting for Yes...'
          : 'Saved Friend';

    const top = document.createElement('div');
    top.className = 'friend-top';
    top.innerHTML = `<strong>${f.username}</strong><span class="muted">${f.uid} · ${statusBadge}</span>`;

    const controls = document.createElement('div');
    controls.className = 'friend-controls';

    const goLiveBtn = document.createElement('button');
    goLiveBtn.className = 'primary';
    goLiveBtn.textContent =
      f.liveStatus === 'live' || f.sharingToThem ? 'Live Active' : 'Go Live (Ask)';
    goLiveBtn.onclick = async () => {
      try {
        await apiFetch(`/api/v1/friends/${encodeURIComponent(f.uid)}/request-location`, {
          method: 'POST'
        });
        loadFriends();
        setStatus(`Live request sent to ${f.username}. Waiting for Yes.`);
      } catch (err) {
        setStatus(err.message);
      }
    };

    const viewBtn = document.createElement('button');
    viewBtn.className = 'teal';
    viewBtn.textContent = 'View on Map';
    viewBtn.onclick = async () => {
      clearTargetTracking();
      trackedFriendUid = f.uid;
      document.getElementById('stopTrackingTargetBtn')?.classList.remove('hidden');
      await pollTrackedTargetOnce(null, f.uid);
    };

    controls.append(goLiveBtn, viewBtn);
    card.append(top, controls);
    wrap.appendChild(card);
  }
}

async function pollTrackedTargetOnce(guestCode = trackedGuestCode, friendUid = trackedFriendUid) {
  try {
    let data = null;
    if (friendUid) {
      const q = new URLSearchParams({ uid: friendUid });
      if (myCoords) {
        q.set('myLat', myCoords.lat);
        q.set('myLng', myCoords.lng);
      }
      data = await apiFetch(`/api/v1/locations/friend?${q.toString()}`);
    } else if (guestCode) {
      const q = new URLSearchParams();
      if (myCoords) {
        q.set('guestLat', myCoords.lat);
        q.set('guestLng', myCoords.lng);
      }
      const res = await fetch(`/api/v1/guest-share/${encodeURIComponent(guestCode)}?${q.toString()}`);
      data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Guest disconnected');
    }

    if (!data) return;

    const moveState = data.moving ? `Moving (${data.speedMps} m/s)` : 'Stationary';
    const etaText = typeof data.etaMinutes === 'number' ? ` · ~${data.etaMinutes} min away` : '';
    updateTargetMarker(data.latitude, data.longitude, `${data.username} · ${moveState}${etaText}`, data.profilePicture);
    setStatus(`${data.username}: ${moveState}${etaText}`);
  } catch (err) {
    if (trackedGuestCode || trackedFriendUid) {
      setStatus(err.message);
      if (trackedGuestCode) clearTargetTracking();
    }
  }
}

// Smooth marker interpolation + periodic live sync
let lastSyncAt = 0;
setInterval(async () => {
  if (targetCurrent && targetGoal && targetMarker) {
    const alpha = 0.25;
    targetCurrent.lat += (targetGoal.lat - targetCurrent.lat) * alpha;
    targetCurrent.lng += (targetGoal.lng - targetCurrent.lng) * alpha;
    targetMarker.setLatLng([targetCurrent.lat, targetCurrent.lng]);
    redrawBlueLine();
  }

  const now = Date.now();
  if (now - lastSyncAt >= 1000) {
    lastSyncAt = now;
    if (trackedFriendUid || trackedGuestCode) {
      await pollTrackedTargetOnce();
    }
    if (token && currentUser && friendsPanel && !friendsPanel.classList.contains('hidden')) {
      loadFriends();
    }
  }
}, 100);

// Profile picture preview and upload
const profilePictureInput = document.getElementById('profilePictureInput');
const profilePicturePreview = document.getElementById('profilePicturePreview');
const profilePictureStatus = document.getElementById('profilePictureStatus');
const saveProfilePictureBtn = document.getElementById('saveProfilePictureBtn');
let selectedProfilePicture = null;

profilePictureInput?.addEventListener('change', () => {
  const file = profilePictureInput.files?.[0];
  selectedProfilePicture = null;
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    profilePictureStatus.textContent = 'Choose a JPG, PNG or WEBP image.';
    profilePictureInput.value = '';
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    profilePictureStatus.textContent = 'Image must be 5 MB or smaller.';
    profilePictureInput.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    selectedProfilePicture = reader.result;
    profilePicturePreview.src = reader.result;
    profilePictureStatus.textContent = 'Preview ready. Select Save Picture to publish it.';
  };
  reader.readAsDataURL(file);
});

saveProfilePictureBtn?.addEventListener('click', async () => {
  if (!selectedProfilePicture) {
    profilePictureStatus.textContent = 'Choose a picture first.';
    return;
  }
  saveProfilePictureBtn.disabled = true;
  profilePictureStatus.textContent = 'Saving picture...';
  try {
    const data = await apiFetch('/api/v1/profile-picture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: selectedProfilePicture })
    });
    currentUser.profilePicture = data.profilePicture;
    profilePicturePreview.src = `${data.profilePicture}?v=${Date.now()}`;
    selectedProfilePicture = null;
    profilePictureInput.value = '';
    profilePictureStatus.textContent = 'Profile picture saved. Your friends can now see it.';
    setStatus('Profile picture updated.');
  } catch (err) {
    profilePictureStatus.textContent = err.message;
  } finally {
    saveProfilePictureBtn.disabled = false;
  }
});

document.getElementById('logoutBtn')?.addEventListener('click', async () => {
  try {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' });
  } catch (_) {}
  token = null;
  currentUser = null;
  localStorage.removeItem('sessionToken');
  localStorage.removeItem('currentUser');
  guestNav?.classList.remove('hidden');
  userNav?.classList.add('hidden');
  allPanels.forEach((p) => p.classList.add('hidden'));
  clearTargetTracking();
  setStatus('Logged out.');
});

// Initialize
(async () => {
  startMyGps();
  if (!token) return;
  try {
    const data = await apiFetch('/api/v1/auth/me');
    currentUser = data.user;
    if (profilePicturePreview) profilePicturePreview.src = currentUser.profilePicture || '/default-avatar.svg';
    guestNav?.classList.add('hidden');
    userNav?.classList.remove('hidden');
    if (document.getElementById('myUidText')) {
      document.getElementById('myUidText').textContent = currentUser.uid;
    }
    if (document.getElementById('profileUsername')) {
      document.getElementById('profileUsername').textContent = currentUser.username;
    }
    if (document.getElementById('profileUid')) {
      document.getElementById('profileUid').textContent = currentUser.uid;
    }

    const params = new URLSearchParams(window.location.search);
    const trackUid = params.get('trackFriend');
    if (trackUid) {
      trackedFriendUid = trackUid.trim().toUpperCase();
      document.getElementById('stopTrackingTargetBtn')?.classList.remove('hidden');
      await pollTrackedTargetOnce(null, trackedFriendUid);
    }

    loadFriends();
  } catch (_) {}
})();
