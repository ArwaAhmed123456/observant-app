import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { AppState, Alert } from 'react-native';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { load, save, KEYS, seedIfEmpty } from '../data/store';
import {
  API_ENABLED, apiGet, apiPost, apiPatch, apiDelete, restoreTokens, setTokens,
  apiUpload,
  idOf, normalizeUser, normalizeSite, normalizeSession, normalizeCheckCall,
  normalizePatrol, normalizeRoster, normalizeAlert, normalizeCheckpoint,
} from '../services/api';
import { registerPushNotifications } from '../services/pushNotifications';
import { compressImageForUpload } from '../utils/imageCompressor';
import { getWhat3WordsSync, formatLocationTelemetry } from '../utils/what3words';
import { getUKDayKey, isCurrentUKWeek } from '../utils/scheduleDates';

const AppContext = createContext(null);
export const useApp = () => useContext(AppContext);

function normalizeRosterTemplate(template) {
  return {
    ...template,
    id: idOf(template),
    guardId: idOf(template.guardId),
    checkpointIds: (template.checkpointIds || []).map(idOf),
  };
}

async function loadRemoteSnapshot(user) {
  const isManager = user.role === 'manager' || user.role === 'admin' || user.role === 'superadmin';
  const safeGet = (path, fallback) => apiGet(path).catch(err => {
    console.warn(`[Snapshot] ${path} fetch non-fatal error:`, err.message);
    return fallback;
  });

  const [sitesResult, shiftsResult, callsResult, patrolsResult, rostersResult, usersResult, alertsResult, templatesResult, auditResult] = await Promise.all([
    safeGet('/api/sites', { sites: [] }),
    safeGet('/api/shifts?limit=500', { sessions: [] }),
    safeGet('/api/check-calls?limit=500', { checkCalls: [] }),
    safeGet('/api/patrols?limit=100', { patrols: [] }),
    safeGet('/api/rosters', { rosters: [] }),
    isManager ? safeGet('/api/users', { users: [] }) : Promise.resolve({ users: [] }),
    isManager ? safeGet('/api/alerts?limit=100', { alerts: [] }) : Promise.resolve({ alerts: [] }),
    isManager ? safeGet('/api/rosters/templates', { templates: [] }) : Promise.resolve({ templates: [] }),
    isManager ? safeGet('/api/audit-logs?limit=100', { logs: [] }) : Promise.resolve({ logs: [] }),
  ]);
  const sites = (sitesResult.sites || []).map(normalizeSite);
  const cpResults = await Promise.allSettled(
    sites.map(site => apiGet(`/api/patrols/checkpoints?siteId=${encodeURIComponent(site.id || site._id)}`))
  );
  const checkpoints = cpResults
    .filter(r => r.status === 'fulfilled' && Array.isArray(r.value?.checkpoints))
    .flatMap(r => r.value.checkpoints.map(normalizeCheckpoint));
  const patrols = (patrolsResult.patrols || []).map(normalizePatrol);
  return {
    users: isManager ? (usersResult.users || []).map(normalizeUser) : [user],
    sites,
    checkpoints,
    shiftSessions: (shiftsResult.sessions || []).map(normalizeSession),
    checkCalls: (callsResult.checkCalls || []).map(normalizeCheckCall),
    patrolSessions: patrols,
    patrolCaptures: patrols.flatMap(patrol => patrol.captures || []),
    rosters: (rostersResult.rosters || []).map(normalizeRoster),
    alerts: (alertsResult.alerts || []).map(alert => ({ ...normalizeAlert(alert), read: !!alert.isRead })),
    rosterTemplates: (templatesResult.templates || []).map(normalizeRosterTemplate),
    auditLogs: (auditResult.logs || []).map(log => ({
      id: idOf(log), action: log.action, actorName: log.actorName || log.actorId?.name || 'System',
      actorRole: log.actorRole || log.actorId?.role || 'system', targetName: log.targetName || '—',
      details: typeof log.details === 'string' ? log.details : log.details ? JSON.stringify(log.details) : '',
      severity: /sos|missed|deactivated/i.test(log.action) ? 'warning' : 'info',
      timestamp: log.createdAt,
    })),
  };
}

// ─── Constants ────────────────────────────────────────────────────────────────
const CHECK_CALL_INTERVAL_MS = 60 * 60 * 1000;   // 1 hour
const CHECK_CALL_WINDOW_MS   = 10 * 60 * 1000;   // 10 min to respond
const PATROL_INTERVAL_MS     = 60 * 60 * 1000;   // 1 hour between patrols
const ANTI_IDLE_MIN_MS       = 10 * 60 * 1000;   // earliest random patrol prompt
const ANTI_IDLE_MAX_MS       = 30 * 60 * 1000;   // latest random patrol prompt
const SHIFT_END_WARN_MS      = 10 * 60 * 1000;   // 10 min before shift end

export function AppProvider({ children }) {
  // ── Auth ──────────────────────────────────────────────────────────────────
  const [currentUser, setCurrentUser]     = useState(null);
  const [authLoading, setAuthLoading]     = useState(true);

  // ── Reference data ────────────────────────────────────────────────────────
  const [users, setUsers]                 = useState([]);
  const [sites, setSites]                 = useState([]);
  const [checkpoints, setCheckpoints]     = useState([]);

  // ── Operational state ─────────────────────────────────────────────────────
  const [shiftSessions, setShiftSessions]   = useState([]);
  const [checkCalls, setCheckCalls]         = useState([]);
  const [patrolSessions, setPatrolSessions] = useState([]);
  const [patrolCaptures, setPatrolCaptures] = useState([]);
  const [randomPromptLogs, setRandomPromptLogs] = useState([]);
  const [alerts, setAlerts]               = useState([]);
  const [rosters, setRosters]             = useState([]);
  const [rosterTemplates, setRosterTemplates] = useState([]);
  const [auditLogs, setAuditLogs]         = useState([]);

  // ── Live timers / UI state ─────────────────────────────────────────────────
  const [activeCheckCall, setActiveCheckCall]   = useState(null);  // pending check call awaiting guard response
  const [activePatrol, setActivePatrol]         = useState(null);  // in-progress patrol session
  const [antiIdlePrompt, setAntiIdlePrompt]     = useState(false); // show surprise patrol prompt
  const [shiftEndWarning, setShiftEndWarning]   = useState(false);

  const checkCallTimerRef   = useRef(null);
  const checkCallExpireRef  = useRef(null);
  const patrolTimerRef      = useRef(null);
  const antiIdleTimerRef    = useRef(null);
  const shiftEndTimerRef    = useRef(null);
  const expireCheckCallHandlerRef = useRef(null);
  const appStateRef         = useRef(AppState.currentState);

  // ─── Load all data from AsyncStorage ──────────────────────────────────────
  const loadAll = useCallback(async () => {
    if (API_ENABLED) {
      const savedTokens = await restoreTokens();
      if (savedTokens?.accessToken) {
        try {
          const { user: rawUser } = await apiGet('/api/auth/me');
          const user = normalizeUser(rawUser);
          const snapshot = await loadRemoteSnapshot(user);
          Object.entries(snapshot).forEach(([key, value]) => {
            const setters = {
              users: setUsers, sites: setSites, checkpoints: setCheckpoints,
              shiftSessions: setShiftSessions, checkCalls: setCheckCalls,
              patrolSessions: setPatrolSessions, patrolCaptures: setPatrolCaptures,
              rosters: setRosters, alerts: setAlerts, rosterTemplates: setRosterTemplates, auditLogs: setAuditLogs,
            };
            setters[key]?.(value);
          });
          setCurrentUser(user);
          registerPushNotifications().catch(() => {});
          const activeShift = snapshot.shiftSessions.find(session => session.guardId === user.id && !session.bookedOffAt);
          const pendingCall = snapshot.checkCalls.find(call => call.guardId === user.id && !call.response);
          const activePatrolRecord = snapshot.patrolSessions.find(patrol => patrol.guardId === user.id && patrol.status === 'in_progress');
          if (activeShift) {
            if (activeShift.scheduledEndAt && new Date(activeShift.scheduledEndAt).getTime() - Date.now() <= SHIFT_END_WARN_MS) setShiftEndWarning(true);
            if (user?.role === 'guard') setActiveCheckCall(pendingCall || null);
            else setActiveCheckCall(null);
            if (activePatrolRecord) {
              const detail = await apiGet(`/api/patrols/${activePatrolRecord.id}`);
              const active = { ...normalizePatrol(detail.patrol), resumedFromServer: true };
              setActivePatrol(active);
              setPatrolSessions(previous => previous.map(item => item.id === active.id ? active : item));
            }
          }
        } catch (error) {
          await setTokens(null);
          await save(KEYS.CURRENT_USER_ID, null);
          setCurrentUser(null);
          console.warn('[Observant] Could not restore server session:', error.message);
        }
      }
      setAuthLoading(false);
      return;
    }
    // Seed before the first read. App-level parallel seeding could race login
    // initialization and leave a fresh install looking like an empty app.
    await seedIfEmpty();
    const [
      u, s, cp, ss, cc, ps, pc, rpl, al, ro, rt, uid, aud
    ] = await Promise.all([
      load(KEYS.USERS),
      load(KEYS.SITES),
      load(KEYS.PATROL_CHECKPOINTS),
      load(KEYS.SHIFT_SESSIONS),
      load(KEYS.CHECK_CALLS),
      load(KEYS.PATROL_SESSIONS),
      load(KEYS.PATROL_CAPTURES),
      load(KEYS.RANDOM_PROMPT_LOGS),
      load(KEYS.ALERTS),
      load(KEYS.SHIFT_ROSTERS),
      load(KEYS.ROSTER_TEMPLATES),
      load(KEYS.CURRENT_USER_ID),
      load(KEYS.AUDIT_LOGS),
    ]);

    setUsers(u || []);
    setSites(s || []);
    setCheckpoints(cp || []);
    setShiftSessions(ss || []);
    setCheckCalls(cc || []);
    setPatrolSessions(ps || []);
    setPatrolCaptures(pc || []);
    setRandomPromptLogs(rpl || []);
    setAlerts(al || []);
    setRosters(ro || []);
    setRosterTemplates((rt || []).map(normalizeRosterTemplate));
    setAuditLogs(aud || []);

    if (uid && u) {
      const found = (u || []).find(x => x.id === uid);
      if (found) setCurrentUser(found);
    }
    setAuthLoading(false);
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);

  const refreshOperationsRef = useRef(null);

  // Register after sign-in/session restore, refresh a rolled token, and retry
  // after the app returns to the foreground.
  useEffect(() => {
    if (!API_ENABLED || !currentUser?.id) return undefined;
    let mounted = true;
    let registration = null;
    const register = () => {
      if (!mounted || registration) return;
      registration = registerPushNotifications()
        .catch(error => {
          console.warn('[Observant] Push registration retry failed:', error?.message || error);
          return false;
        })
        .finally(() => { registration = null; });
    };
    register();
    const tokenSubscription = Notifications.addPushTokenListener(register);
    const appStateSubscription = AppState.addEventListener('change', state => {
      if (state === 'active') register();
    });

    // Handle notifications received in the foreground: show immediate in-app Alert modal and refresh
    const receivedSubscription = Notifications.addNotificationReceivedListener(notification => {
      const content = notification?.request?.content;
      if (content?.title || content?.body) {
        Alert.alert(content.title || 'Security Alert', content.body || '', [{ text: 'OK' }]);
      }
      refreshOperationsRef.current?.();
    });
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(() => {
      refreshOperationsRef.current?.();
    });

    return () => {
      mounted = false;
      tokenSubscription.remove();
      appStateSubscription.remove();
      receivedSubscription.remove();
      responseSubscription.remove();
    };
  }, [currentUser?.id]);

  useEffect(() => {
    if (!API_ENABLED || !currentUser) return undefined;
    const refreshOperations = async () => {
      refreshOperationsRef.current = refreshOperations;
      try {
        const [shifts, calls, patrols, alerts, prompts, rostersResult, checkpointsResult] = await Promise.all([
          apiGet('/api/shifts?limit=500'),
          apiGet('/api/check-calls?limit=500'),
          apiGet('/api/patrols?limit=100'),
          currentUser.role === 'guard' ? Promise.resolve({ alerts: [] }) : apiGet('/api/alerts?limit=100'),
          apiGet('/api/patrols/random-prompt?limit=100'),
          apiGet('/api/rosters'),
          // Refresh checkpoints so guards see newly-assigned checkpoints without re-logging in
          (async () => {
            try {
              const sitesRes = await apiGet('/api/sites');
              const siteList = sitesRes.sites || [];
              const cpBySite = await Promise.allSettled(
                siteList.map(site => apiGet(`/api/patrols/checkpoints?siteId=${encodeURIComponent(site._id || site.id)}`))
              );
              const successfulCheckpoints = cpBySite
                .filter(res => res.status === 'fulfilled' && Array.isArray(res.value?.checkpoints))
                .flatMap(res => res.value.checkpoints.map(normalizeCheckpoint));
              return { checkpoints: successfulCheckpoints };
            } catch {
              return { checkpoints: [] };
            }
          })(),
        ]);
        setShiftSessions((shifts.sessions || []).map(normalizeSession));
        const activeShift = (shifts.sessions || []).find(session => idOf(session.guardId) === currentUser.id && !session.bookedOffAt);
        if (activeShift?.scheduledEndAt && new Date(activeShift.scheduledEndAt).getTime() - Date.now() <= SHIFT_END_WARN_MS) setShiftEndWarning(true);
        const callsList = (calls.checkCalls || []).map(normalizeCheckCall);
        setCheckCalls(callsList);
        const pending = callsList.find(call => call.guardId === currentUser.id && !call.response);
        if (currentUser?.role === 'guard') setActiveCheckCall(pending || null);
        else setActiveCheckCall(null);
        const patrolList = (patrols.patrols || []).map(normalizePatrol);
        setPatrolSessions(patrolList);
        setRosters((rostersResult.rosters || []).map(normalizeRoster));
        const active = patrolList.find(patrol => patrol.guardId === currentUser.id && patrol.status === 'in_progress');
        if (active && !activePatrol) {
          const detail = await apiGet(`/api/patrols/${active.id}`);
          setActivePatrol({ ...normalizePatrol(detail.patrol), resumedFromServer: true });
        } else if (!active && activePatrol) {
          // Server has no in-progress patrol — clear the stale local one
          setActivePatrol(null);
          setPatrolCaptures([]);
        }
        setAlerts(previous => {
          // Keep any alerts already dismissed (read) locally — don't re-add them from server
          const dismissedIds = new Set(previous.filter(a => a.read).map(a => a.id));
          const incoming = (alerts.alerts || []).map(alert => ({ ...normalizeAlert(alert), read: !!alert.isRead }));
          const filtered = incoming.filter(a => !dismissedIds.has(a.id));
          // Merge: keep dismissed ones out, update the rest
          return filtered;
        });
        if (checkpointsResult.checkpoints?.length) setCheckpoints(checkpointsResult.checkpoints);
        const promptList = prompts.logs || [];
        setRandomPromptLogs(promptList.map(prompt => ({ ...prompt, id: idOf(prompt), guardId: idOf(prompt.guardId), sessionId: idOf(prompt.shiftSessionId) })));
        if (currentUser.role === 'guard') setAntiIdlePrompt(promptList.some(prompt =>
          idOf(prompt.guardId) === currentUser.id && !prompt.responded && !prompt.managerAlerted
          && (!prompt.expiresAt || new Date(prompt.expiresAt).getTime() > Date.now())
        ));
      } catch (error) {
        if (error.status === 401 || error.message?.includes('expired') || error.message?.includes('deactivated') || error.message?.includes('not found') || error.message?.includes('revoked')) {
          console.warn('[Observant] Active account no longer valid or deleted. Signing out.');
          logout();
          return;
        }
        console.warn('[Observant] Operation refresh failed:', error.message);
      }
    };
    refreshOperations();
    const interval = setInterval(refreshOperations, 30_000);
    return () => clearInterval(interval);
  }, [currentUser?.id, currentUser?.role, activePatrol?.id]);

  // ─── Handle app coming to foreground — resume timers if shift is active ───
  useEffect(() => {
    const sub = AppState.addEventListener('change', nextState => {
      if (appStateRef.current.match(/inactive|background/) && nextState === 'active') {
        rehydrateTimers();
      }
      appStateRef.current = nextState;
    });
    return () => sub.remove();
  });

  // ─── Audit Log ────────────────────────────────────────────────────────────
  const addAuditLog = useCallback(async ({ action, actorName, actorRole, targetName, details, severity = 'info' }) => {
    if (API_ENABLED) return null; // The server writes actor-attributed audit records for remote operations.
    const newEntry = {
      id: `aud_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
      action,
      actorName: actorName || currentUser?.name || 'System',
      actorRole: actorRole || currentUser?.role || 'system',
      targetName: targetName || '—',
      details: details || '',
      severity,
      timestamp: new Date().toISOString(),
    };
    const current = await load(KEYS.AUDIT_LOGS) || [];
    const updated = [newEntry, ...current];
    await save(KEYS.AUDIT_LOGS, updated);
    setAuditLogs(updated);
    return newEntry;
  }, [currentUser]);

  // ─── Helpers ──────────────────────────────────────────────────────────────
  const clearAllTimers = () => {
    [checkCallTimerRef, checkCallExpireRef, patrolTimerRef, antiIdleTimerRef, shiftEndTimerRef]
      .forEach(r => { if (r?.current) { clearTimeout(r.current); r.current = null; } });
  };

  // ─── Auth ─────────────────────────────────────────────────────────────────
  const login = useCallback(async (email, password) => {
    if (API_ENABLED) {
      setAuthLoading(true);
      try {
        const response = await apiPost('/api/auth/login', { email: email.trim().toLowerCase(), password });
        await setTokens({ accessToken: response.accessToken, refreshToken: response.refreshToken });
        const user = normalizeUser(response.user);
        await save(KEYS.CURRENT_USER_ID, user.id);

        try {
          const snapshot = await loadRemoteSnapshot(user);
          setUsers(snapshot.users || []); setSites(snapshot.sites || []); setCheckpoints(snapshot.checkpoints || []);
          setShiftSessions(snapshot.shiftSessions || []); setCheckCalls(snapshot.checkCalls || []);
          setPatrolSessions(snapshot.patrolSessions || []); setPatrolCaptures(snapshot.patrolCaptures || []);
          setRosters(snapshot.rosters || []); setAlerts(snapshot.alerts || []); setRosterTemplates(snapshot.rosterTemplates || []);
          setAuditLogs(snapshot.auditLogs || []);
          if (user.role === 'guard') {
            setActiveCheckCall((snapshot.checkCalls || []).find(item => item.guardId === user.id && !item.response) || null);
          } else {
            setActiveCheckCall(null);
          }
          const activePatrolRecord = (snapshot.patrolSessions || []).find(item => item.guardId === user.id && item.status === 'in_progress');
          if (activePatrolRecord) {
            const detail = await apiGet(`/api/patrols/${activePatrolRecord.id}`).catch(() => null);
            if (detail?.patrol) setActivePatrol(normalizePatrol(detail.patrol));
          }
        } catch (snapshotErr) {
          console.warn('[Login] Snapshot hydration fallback:', snapshotErr.message);
        }

        // Hydrate currentUser AFTER snapshot state is populated to prevent crash on newly mounted screens
        setCurrentUser(user);

        // Immediately register push token on successful login
        registerPushNotifications().catch(pushErr =>
          console.warn('[Login] Immediate push token registration warning:', pushErr.message)
        );

        return { success: true, user };
      } catch (error) {
        await setTokens(null);
        return { success: false, error: error.message };
      } finally {
        setAuthLoading(false);
      }
    }
    const allUsers = await load(KEYS.USERS);
    const user = (allUsers || []).find(
      u => u.email.toLowerCase() === email.toLowerCase().trim() && u.password === password
    );
    if (!user) return { success: false, error: 'Incorrect email or password.' };
    if (user.status === 'inactive') {
      return { success: false, error: 'Your account has been deactivated. Please contact Super Admin.' };
    }
    setCurrentUser(user);
    await save(KEYS.CURRENT_USER_ID, user.id);
    return { success: true, user };
  }, []);

  const logout = useCallback(async () => {
    clearAllTimers();
    setCurrentUser(null);
    setUsers([]);
    setSites([]);
    setCheckpoints([]);
    setShiftSessions([]);
    setCheckCalls([]);
    setPatrolSessions([]);
    setPatrolCaptures([]);
    setRandomPromptLogs([]);
    setAlerts([]);
    setRosters([]);
    setRosterTemplates([]);
    setAuditLogs([]);
    setActiveCheckCall(null);
    setActivePatrol(null);
    setAntiIdlePrompt(false);
    setShiftEndWarning(false);
    try {
      await save(KEYS.CURRENT_USER_ID, null);
    } catch (e) {
      console.warn('[Observant] Error clearing local auth keys:', e);
    }
    if (API_ENABLED) {
      try {
        await Promise.race([
          Promise.allSettled([
            apiPatch('/api/auth/me/fcm-token', { fcmToken: null }).catch(() => {}),
            apiPost('/api/auth/logout', {}).catch(() => {}),
          ]),
          new Promise(resolve => setTimeout(resolve, 800))
        ]);
      } catch {}
      try {
        await setTokens(null);
      } catch (e) {
        console.warn('[Observant] Error clearing local tokens:', e);
      }
    }
  }, []);

  // ─── Super Admin User Management ──────────────────────────────────────────
  const createUser = useCallback(async (userData) => {
    if (API_ENABLED) {
      try {
        const response = await apiPost('/api/users', {
          name: userData.name.trim(), email: userData.email.trim().toLowerCase(),
          password: userData.password, role: userData.role === 'superadmin' ? 'admin' : (userData.role || 'guard'),
          badgeNumber: userData.badgeNumber, phone: userData.phone,
          siteId: userData.siteId || null, managedSiteIds: userData.siteIds || [],
          assignedSiteIds: userData.role === 'guard' ? (userData.assignedSiteIds || [userData.siteId].filter(Boolean)) : undefined,
        });
        const user = normalizeUser(response.user);
        setUsers(previous => [user, ...previous.filter(existing => String(existing.id || existing._id) !== String(user.id || user._id))]);
        return { success: true, user };
      } catch (error) { return { success: false, error: error.message }; }
    }
    const allUsers = await load(KEYS.USERS) || [];
    const normalizedEmail = (userData.email || '').trim().toLowerCase();
    if (allUsers.some(u => u.email.toLowerCase() === normalizedEmail)) {
      return { success: false, error: 'An account with this email address already exists.' };
    }
    const newUser = {
      id: `u_${Date.now()}`,
      name: userData.name.trim(),
      email: normalizedEmail,
      password: userData.password || 'welcome123',
      role: userData.role || 'guard',
      status: userData.status || 'active',
      badgeNumber: userData.badgeNumber || `SG-${Math.floor(1000 + Math.random() * 9000)}`,
      phone: userData.phone || '',
      siteId: userData.role === 'guard' ? userData.siteId : undefined,
      assignedSiteIds: userData.role === 'guard' ? (userData.assignedSiteIds || [userData.siteId].filter(Boolean)) : undefined,
      siteIds: userData.role === 'manager' ? (userData.siteIds || [userData.siteId].filter(Boolean)) : undefined,
      createdAt: new Date().toISOString(),
    };
    const updated = [newUser, ...allUsers];
    await save(KEYS.USERS, updated);
    setUsers(updated);

    await addAuditLog({
      action: 'ACCOUNT_CREATED',
      targetName: `${newUser.name} (${newUser.badgeNumber})`,
      details: `Created new ${newUser.role.toUpperCase()} account with email ${newUser.email}. Assigned site: ${userData.siteId || (userData.siteIds && userData.siteIds.join(', ')) || 'None'}.`,
      severity: 'info',
    });

    return { success: true, user: newUser };
  }, [addAuditLog]);

  const createSite = useCallback(async (siteData) => {
    const payload = {
      name: siteData.name.trim(),
      address: siteData.address?.trim() || null,
      postcode: siteData.postcode?.trim() || null,
      managerId: siteData.managerId || currentUser?.id || null,
      what3words: siteData.what3words?.trim() || null,
      latitude: siteData.latitude != null ? Number(siteData.latitude) : undefined,
      longitude: siteData.longitude != null ? Number(siteData.longitude) : undefined,
      altitude: siteData.altitude != null ? Number(siteData.altitude) : undefined,
      geofenceRadiusMetres: Number(siteData.geofenceRadiusMetres || siteData.geofenceRadius) || 250,
      notes: siteData.notes || null,
    };
    if (API_ENABLED) {
      try {
        const response = await apiPost('/api/sites', payload);
        const site = normalizeSite(response.site);
        setSites(previous => [site, ...previous.filter(item => String(item.id || item._id) !== String(site.id || site._id))]);
        const currentUserId = String(currentUser?.id || currentUser?._id || '');
        if (String(site.managerId || payload.managerId || '') === currentUserId) {
          const siteId = String(site.id || site._id);
          setCurrentUser(previous => {
            if (!previous) return previous;
            const managedSiteIds = [...new Set([
              ...(previous.siteIds || []), ...(previous.managedSiteIds || []), siteId,
            ].map(String))];
            return { ...previous, siteIds: managedSiteIds, managedSiteIds };
          });
        }
        return { success: true, site, alreadyRegistered: Boolean(response.alreadyRegistered), what3wordsLookupUnavailable: Boolean(response.what3wordsLookupUnavailable) };
      } catch (error) {
        return { success: false, error: error.message };
      }
    }
    const allSites = await load(KEYS.SITES) || [];
    const existingSite = allSites.find(site =>
      site.active !== false &&
      String(site.managerId || '') === String(payload.managerId || '') &&
      String(site.name || '').trim().toLowerCase() === payload.name.toLowerCase() &&
      String(site.address || '').trim().toLowerCase() === String(payload.address || '').toLowerCase()
    );
    if (existingSite) {
      setSites(previous => [existingSite, ...previous.filter(item => String(item.id || item._id) !== String(existingSite.id || existingSite._id))]);
      return { success: true, site: existingSite, alreadyRegistered: true };
    }
    const newSite = {
      id: `s_${Date.now()}`,
      name: payload.name,
      address: payload.address || '',
      postcode: payload.postcode || '',
      managerId: payload.managerId || currentUser?.id || 'u2',
      what3words: payload.what3words || null,
      latitude: payload.latitude != null ? payload.latitude : 51.5050,
      longitude: payload.longitude != null ? payload.longitude : -0.0195,
      altitude: payload.altitude != null ? payload.altitude : null,
      geofenceRadiusMeters: payload.geofenceRadiusMetres,
      notes: payload.notes || '',
      active: true,
      createdAt: new Date().toISOString(),
    };
    const updated = [newSite, ...allSites];
    await save(KEYS.SITES, updated);
    setSites(previous => [newSite, ...previous.filter(item => String(item.id || item._id) !== String(newSite.id))]);
    if (String(payload.managerId || '') === String(currentUser?.id || currentUser?._id || '')) {
      const managedSiteIds = [...new Set([...(currentUser?.siteIds || []), newSite.id].map(String))];
      setCurrentUser(previous => previous ? { ...previous, siteIds: managedSiteIds, managedSiteIds } : previous);
    }
    await addAuditLog({
      action: 'SITE_CREATED',
      targetName: newSite.name,
      details: `New site registered: ${newSite.name} with perimeter geofence ${newSite.geofenceRadiusMeters}m.`,
      severity: 'info',
    });
    return { success: true, site: newSite };
  }, [currentUser, addAuditLog]);

  const updateSite = useCallback(async (siteId, updates) => {
    if (API_ENABLED) {
      try {
        const response = await apiPatch(`/api/sites/${siteId}`, updates);
        const updated = normalizeSite(response.site);
        setSites(previous => previous.map(s => (s.id === siteId || s._id === siteId) ? updated : s));
        return { success: true, site: updated };
      } catch (error) {
        return { success: false, error: error.message };
      }
    }
    const allSites = await load(KEYS.SITES) || [];
    const target = allSites.find(s => s.id === siteId || s._id === siteId);
    if (!target) return { success: false, error: 'Site not found' };
    const updated = { ...target, ...updates, updatedAt: new Date().toISOString() };
    const updatedList = allSites.map(s => (s.id === siteId || s._id === siteId) ? updated : s);
    await save(KEYS.SITES, updatedList);
    setSites(updatedList);
    await addAuditLog({
      action: 'SITE_UPDATED',
      targetName: updated.name,
      details: `Site fields updated: ${Object.keys(updates).join(', ')}.`,
      severity: 'info',
    });
    return { success: true, site: updated };
  }, [addAuditLog]);

  const deleteSite = useCallback(async (siteId) => {
    const siteIdStr = String(siteId || '');
    const removeSiteFromLocalState = () => {
      setSites(previous => previous.filter(site => String(site.id || site._id || '') !== siteIdStr));
      setUsers(previous => previous.map(user => {
        if (user.role !== 'guard') return user;
        const assignedSiteIds = [...new Set([...(user.assignedSiteIds || []), user.siteId].filter(Boolean).map(String))]
          .filter(id => id !== siteIdStr);
        const siteId = String(user.siteId || '') === siteIdStr
          ? (assignedSiteIds[0] || null)
          : user.siteId;
        return { ...user, siteId, assignedSiteIds };
      }));
      const managerId = String(currentUser?.id || currentUser?._id || '');
      setCurrentUser(previous => {
        if (!previous || String(previous.id || previous._id || '') !== managerId) return previous;
        const managedSiteIds = [...new Set([...(previous.managedSiteIds || []), ...(previous.siteIds || [])].map(String))]
          .filter(id => id !== siteIdStr);
        return { ...previous, managedSiteIds, siteIds: managedSiteIds };
      });
    };
    if (API_ENABLED) {
      try {
        await apiDelete(`/api/sites/${siteIdStr}`);
        removeSiteFromLocalState();
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    }
    const allSites = await load(KEYS.SITES) || [];
    const target = allSites.find(s => String(s.id || s._id || '') === siteIdStr);
    if (!target) return { success: false, error: 'Site not found' };
    const updatedList = allSites.filter(s => String(s.id || s._id || '') !== siteIdStr);
    await save(KEYS.SITES, updatedList);
    removeSiteFromLocalState();
    await addAuditLog({
      action: 'SITE_DEACTIVATED',
      targetName: target.name,
      details: `Site ${target.name} deactivated.`,
      severity: 'warning',
    });
    return { success: true };
  }, [currentUser, addAuditLog]);

  const editShift = useCallback(async (shiftId, updates) => {
    if (API_ENABLED) {
      try {
        const response = await apiPatch(`/api/shifts/${shiftId}`, updates);
        const updated = normalizeSession(response.session);
        setShiftSessions(previous => previous.map(s => (s.id === shiftId || s._id === shiftId) ? updated : s));
        return { success: true, session: updated };
      } catch (error) {
        return { success: false, error: error.message };
      }
    }
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    const target = allSessions.find(s => s.id === shiftId || s._id === shiftId);
    if (!target) return { success: false, error: 'Session not found' };
    const updated = { ...target, ...updates, updatedAt: new Date().toISOString() };
    const updatedList = allSessions.map(s => (s.id === shiftId || s._id === shiftId) ? updated : s);
    await save(KEYS.SHIFT_SESSIONS, updatedList);
    setShiftSessions(updatedList);
    return { success: true, session: updated };
  }, []);

  const updateUser = useCallback(async (userId, updates) => {
    if (API_ENABLED) {
      try {
        const { user: saved } = await apiPatch(`/api/users/${userId}`, {
          ...updates,
          ...(updates.status ? { active: updates.status !== 'inactive' } : {}),
          ...(updates.siteIds ? { managedSiteIds: updates.siteIds } : {}),
          ...(updates.assignedSiteIds ? { siteId: updates.siteId || updates.assignedSiteIds[0], assignedSiteIds: updates.assignedSiteIds } : {}),
        });
        const user = normalizeUser(saved);
        setUsers(previous => previous.map(item => item.id === userId ? user : item));
        if (currentUser?.id === userId) setCurrentUser(user);
        return { success: true };
      } catch (error) { return { success: false, error: error.message }; }
    }
    const allUsers = await load(KEYS.USERS) || [];
    const target = allUsers.find(u => u.id === userId);
    if (!target) return { success: false, error: 'User not found' };

    const updatedList = allUsers.map(u => (u.id === userId ? { ...u, ...updates } : u));
    await save(KEYS.USERS, updatedList);
    setUsers(updatedList);
    if (currentUser?.id === userId) {
      setCurrentUser(prev => ({ ...prev, ...updates }));
    }

    await addAuditLog({
      action: 'ACCOUNT_UPDATED',
      targetName: `${target.name} (${target.badgeNumber})`,
      details: `Account fields modified: ${Object.keys(updates).join(', ')}.`,
      severity: 'info',
    });

    return { success: true };
  }, [currentUser, addAuditLog]);

  const toggleUserStatus = useCallback(async (userId) => {
    if (API_ENABLED) {
      const target = users.find(user => user.id === userId);
      if (!target) return { success: false, error: 'User not found' };
      const active = target.status === 'inactive';
      try {
        const { user: saved } = await apiPatch(`/api/users/${userId}`, { active });
        const updated = normalizeUser(saved);
        setUsers(previous => previous.map(user => user.id === userId ? updated : user));
        return { success: true, status: updated.status };
      } catch (error) { return { success: false, error: error.message }; }
    }
    const allUsers = await load(KEYS.USERS) || [];
    const target = allUsers.find(u => u.id === userId);
    if (!target) return { success: false, error: 'User not found' };
    const newStatus = target.status === 'inactive' ? 'active' : 'inactive';

    const updatedList = allUsers.map(u => (u.id === userId ? { ...u, status: newStatus } : u));
    await save(KEYS.USERS, updatedList);
    setUsers(updatedList);

    await addAuditLog({
      action: newStatus === 'inactive' ? 'ACCOUNT_DEACTIVATED' : 'ACCOUNT_ACTIVATED',
      targetName: `${target.name} (${target.badgeNumber})`,
      details: `Account status updated to ${newStatus.toUpperCase()}.`,
      severity: newStatus === 'inactive' ? 'warning' : 'info',
    });

    return { success: true, status: newStatus };
  }, [addAuditLog]);

  const deleteUser = useCallback(async (userId) => {
    if (!userId) return { success: false, error: 'No user selected' };
    const idStr = String(userId);
    const isSelf = String(currentUser?.id || currentUser?._id || '') === idStr;
    if (API_ENABLED) {
      try {
        await apiDelete(`/api/users/${idStr}`);
        setUsers(previous => previous.filter(user => String(user.id || user._id || '') !== idStr));
        if (isSelf) {
          await logout();
        }
        return { success: true };
      } catch (error) { return { success: false, error: error.message }; }
    }
    const allUsers = await load(KEYS.USERS) || [];
    const target = allUsers.find(u => String(u.id || u._id || '') === idStr) || (isSelf ? currentUser : null);
    if (!target) return { success: false, error: 'User not found' };

    const updatedList = allUsers.filter(u => String(u.id || u._id || '') !== idStr);
    await save(KEYS.USERS, updatedList);
    setUsers(updatedList);

    await addAuditLog({
      action: 'ACCOUNT_DELETED',
      targetName: `${target.name || 'User'} (${target.badgeNumber || '—'})`,
      details: `Account permanently removed from system database. Role: ${target.role || 'user'}.`,
      severity: 'warning',
    });

    if (isSelf) {
      await logout();
    }

    return { success: true };
  }, [currentUser, addAuditLog, logout]);

  const deleteAccount = useCallback(async (userId = null) => {
    const targetId = userId || currentUser?.id || currentUser?._id;
    if (!targetId) return { success: false, error: 'No user selected' };
    const res = await deleteUser(targetId);
    if (res?.success) {
      const curId = String(currentUser?.id || currentUser?._id || '');
      if (String(targetId) === curId) {
        await logout();
      }
    }
    return res;
  }, [currentUser, deleteUser, logout]);

  // ── Geographic Movement & Breadcrumb Tracking ──────────────────────────────
  const [guardMovements, setGuardMovements] = useState({});

  const recordMovementBreadcrumb = useCallback(async (guardId, locationData) => {
    if (!guardId || !locationData || locationData.latitude == null) return;
    const w3w = locationData.what3words || getWhat3WordsSync(locationData.latitude, locationData.longitude);
    const point = {
      latitude: Number(locationData.latitude),
      longitude: Number(locationData.longitude),
      altitude: locationData.altitude != null ? Number(locationData.altitude) : null,
      accuracy: locationData.accuracy != null ? Number(locationData.accuracy) : null,
      what3words: w3w,
      timestamp: locationData.timestamp || new Date().toISOString(),
    };

    setUsers(prev => prev.map(u => (u.id === guardId || u._id === guardId) ? { ...u, lastLocation: point } : u));

    setGuardMovements(prev => {
      const list = prev[guardId] || [];
      const updated = [point, ...list.slice(0, 99)];
      save(`guard_movements_${guardId}`, updated);
      return { ...prev, [guardId]: updated };
    });
  }, []);

  const getGuardMovementTrail = useCallback((guardId) => {
    return guardMovements[guardId] || [];
  }, [guardMovements]);

  const updatePassword = useCallback(async (userId, oldPassword, newPassword) => {
    if (API_ENABLED) {
      try {
        await apiPost('/api/auth/change-password', { currentPassword: oldPassword, newPassword });
        await setTokens(null);
        setCurrentUser(null);
        return { success: true, requiresLogin: true };
      } catch (error) { return { success: false, error: error.message }; }
    }
    const allUsers = await load(KEYS.USERS) || [];
    const target = allUsers.find(u => u.id === userId);
    if (!target) return { success: false, error: 'User not found' };
    if (target.password !== oldPassword) {
      return { success: false, error: 'Current password does not match.' };
    }
    const updatedList = allUsers.map(u => (u.id === userId ? { ...u, password: newPassword } : u));
    await save(KEYS.USERS, updatedList);
    setUsers(updatedList);

    await addAuditLog({
      action: 'PASSWORD_CHANGED',
      targetName: target.name,
      details: `User changed password successfully.`,
      severity: 'info',
    });

    return { success: true };
  }, [addAuditLog]);

  const resetPasswordWithCode = useCallback(async (email, code, newPassword) => {
    if (API_ENABLED) {
      try {
        await apiPost('/api/auth/reset-password', { email: email.trim().toLowerCase(), code, newPassword });
        return { success: true };
      } catch (error) { return { success: false, error: error.message }; }
    }
    const allUsers = await load(KEYS.USERS) || [];
    const normalizedEmail = (email || '').trim().toLowerCase();
    const target = allUsers.find(u => u.email.toLowerCase() === normalizedEmail);
    if (!target) {
      return { success: false, error: 'No account with this email address exists.' };
    }
    const updatedList = allUsers.map(u => (u.id === target.id ? { ...u, password: newPassword } : u));
    await save(KEYS.USERS, updatedList);
    setUsers(updatedList);

    await addAuditLog({
      action: 'PASSWORD_RESET',
      targetName: target.name,
      details: `Account password was reset using verification code.`,
      severity: 'info',
    });

    return { success: true };
  }, [addAuditLog]);

  // ─── Helpers ──────────────────────────────────────────────────────────────
  const getActiveSession = useCallback((guardId) => {
    return shiftSessions.find(s => s.guardId === guardId && !s.bookedOffAt) || null;
  }, [shiftSessions]);

  const getTodayRoster = useCallback((guardId, siteId = null) => {
    const targetGuard = String(guardId || '');
    const matches = rosters.filter(r =>
      String(r.guardId?._id || r.guardId?.id || r.guardId || '') === targetGuard &&
      (!siteId || String(r.siteId?._id || r.siteId?.id || r.siteId || '') === String(siteId))
    );
    return matches.find(r => isThisWeek(r.weekStartDate)) || matches
      .filter(r => r.recurringWeekly)
      .sort((a, b) => String(b.weekStartDate || '').localeCompare(String(a.weekStartDate || '')))[0] || null;
  }, [rosters]);

  const addAlert = useCallback(async (alert) => {
    if (API_ENABLED) return null; // The API persists and routes operational alerts.
    const newAlert = {
      id: `al_${Date.now()}`,
      createdAt: new Date().toISOString(),
      read: false,
      ...alert,
    };
    const updated = await load(KEYS.ALERTS);
    const list = [newAlert, ...(updated || [])];
    await save(KEYS.ALERTS, list);
    setAlerts(list);
    return newAlert;
  }, []);

  // ─── Shift: Book On ───────────────────────────────────────────────────────
  const bookOn = useCallback(async (guardId, siteId, coords = null) => {
    if (API_ENABLED) {
      const scheduledEnd = getTodayRoster(guardId, siteId)?.days?.[todayKey()]?.end;
      let scheduledEndAt = null;
      if (scheduledEnd) {
        const [hours, minutes] = scheduledEnd.split(':').map(Number);
        const end = new Date();
        end.setHours(hours, minutes, 0, 0);
        if (end <= new Date()) end.setDate(end.getDate() + 1);
        scheduledEndAt = end.toISOString();
      }
      const payload = { siteId, scheduledEndAt };
      if (coords?.latitude != null && coords?.longitude != null) {
        payload.latitude = coords.latitude;
        payload.longitude = coords.longitude;
      }
      const { session: remoteSession } = await apiPost('/api/shifts/book-on', payload);
      const session = normalizeSession(remoteSession);
      setShiftSessions(previous => [session, ...previous.filter(item => item.id !== session.id)]);
      setActiveCheckCall(null);
      setShiftEndWarning(false);
      // Server worker creates hourly calls and expires them even if the app is closed.
      startShiftEndTimer(session);
      registerPushNotifications().catch(() => {});
      return session;
    }
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    // Close any stale open session for this guard
    const cleaned = allSessions.map(s =>
      s.guardId === guardId && !s.bookedOffAt
        ? { ...s, bookedOffAt: new Date().toISOString(), autoEnded: true }
        : s
    );

    const existingAtOtherSite = allSessions.find(session => session.guardId === guardId && !session.bookedOffAt && String(session.siteId) !== String(siteId));
    if (existingAtOtherSite) throw new Error('You are already booked on at another site. Book off before starting a shift here.');
    const roster = getTodayRoster(guardId, siteId);
    const scheduledStart = roster?.days?.[todayKey()]?.start || null;
    const scheduledEnd   = roster?.days?.[todayKey()]?.end   || null;
    const now = new Date();
    let punctuality = 'unscheduled';
    if (scheduledStart) {
      const diff = getMinutesFromTime(now, scheduledStart);
      punctuality = diff <= 0 ? 'on_time' : diff <= 15 ? 'slightly_late' : 'late';
    }

    const session = {
      id: `ss_${Date.now()}`,
      guardId,
      siteId,
      bookedOnAt: now.toISOString(),
      bookedOffAt: null,
      scheduledStart,
      scheduledEnd,
      punctuality,
      checkCallCount: 0,
      missedCheckCalls: 0,
      patrolCount: 0,
    };

    const updated = [...cleaned, session];
    await save(KEYS.SHIFT_SESSIONS, updated);
    setShiftSessions(updated);

    // Start timers
    startCheckCallTimer(session);
    startShiftEndTimer(session);

    return session;
  }, [getTodayRoster, shiftSessions, startCheckCallTimer, startShiftEndTimer, scheduleNextPatrolTimer]);

  // ─── Shift: Book Off ──────────────────────────────────────────────────────
  const bookOff = useCallback(async (sessionId, options = {}) => {
    if (API_ENABLED) {
      try {
        const { session: remoteSession } = await apiPost('/api/shifts/book-off', {
          sessionId,
          override: true,
          isEarlyOverride: options.isEarlyOverride ?? true,
          overrideReason: options.overrideReason || 'Guard shift book-off'
        });
        clearAllTimers();
        setActiveCheckCall(null);
        setActivePatrol(null);
        setAntiIdlePrompt(false);
        setShiftEndWarning(false);
        if (remoteSession) {
          const session = normalizeSession(remoteSession);
          setShiftSessions(previous => previous.map(item => item.id === session.id ? session : item));
        }
        return { success: true };
      } catch (err) {
        return { success: false, error: err.message || 'Could not complete book off.' };
      }
    }
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    clearAllTimers();
    setActiveCheckCall(null);
    setActivePatrol(null);
    setAntiIdlePrompt(false);
    setShiftEndWarning(false);
    const updated = allSessions.map(s =>
      s.id === sessionId ? { ...s, bookedOffAt: new Date().toISOString() } : s
    );
    await save(KEYS.SHIFT_SESSIONS, updated);
    setShiftSessions(updated);
    return { success: true };
  }, []);

  // ─── Check Call Timers ────────────────────────────────────────────────────
  const startCheckCallTimer = useCallback((session) => {
    if (API_ENABLED) return;
    if (checkCallTimerRef.current) clearTimeout(checkCallTimerRef.current);
    checkCallTimerRef.current = setTimeout(() => {
      fireCheckCall(session);
    }, CHECK_CALL_INTERVAL_MS);
  }, []);

  const fireCheckCall = useCallback(async (session) => {
    if (API_ENABLED) {
      try {
        const { checkCall } = await apiPost('/api/check-calls/fire', { isRandom: false });
        const call = normalizeCheckCall(checkCall);
        setCheckCalls(previous => [call, ...previous]);
        setActiveCheckCall(call);
        if (checkCallExpireRef.current) clearTimeout(checkCallExpireRef.current);
        checkCallExpireRef.current = setTimeout(() => expireCheckCallHandlerRef.current?.(call, session), Math.max(0, new Date(call.expiresAt).getTime() - Date.now()));
      } catch (error) {
        console.warn('[Observant] Could not open check call:', error.message);
      }
      return;
    }
    const cc = {
      id: `cc_${Date.now()}`,
      sessionId: session.id,
      guardId: session.guardId,
      siteId: session.siteId,
      firedAt: new Date().toISOString(),
      respondedAt: null,
      response: null,  // 'yes' | 'no' | 'missed'
      note: null,
      isRandom: false,
      managerAlerted: false,
    };

    const allCC = await load(KEYS.CHECK_CALLS) || [];
    const updated = [...allCC, cc];
    await save(KEYS.CHECK_CALLS, updated);
    setCheckCalls(updated);
    setActiveCheckCall(cc);

    // Start 10-min expiry window
    if (checkCallExpireRef.current) clearTimeout(checkCallExpireRef.current);
    checkCallExpireRef.current = setTimeout(() => {
      expireCheckCall(cc, session);
    }, CHECK_CALL_WINDOW_MS);
  }, []);

  const respondToCheckCall = useCallback(async (checkCallId, response, note = null, extra = {}) => {
    if (checkCallExpireRef.current) {
      clearTimeout(checkCallExpireRef.current);
      checkCallExpireRef.current = null;
    }

    let checkCallLocation = extra?.location || null;
    if (!checkCallLocation) {
      try {
        let permission = await Location.getForegroundPermissionsAsync();
        if (permission.status !== 'granted') permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status === 'granted') {
          const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
          checkCallLocation = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            altitude: position.coords.altitude != null ? Math.round(position.coords.altitude * 10) / 10 : null,
            accuracy: position.coords.accuracy != null ? Math.round(position.coords.accuracy) : null,
            what3words: getWhat3WordsSync(position.coords.latitude, position.coords.longitude),
          };
          if (currentUser?.id) {
            recordMovementBreadcrumb(currentUser.id, checkCallLocation);
          }
        }
      } catch { /* Check call response remains available without location access. */ }
    }

    if (API_ENABLED) {
      const form = new FormData();
      form.append('response', response);
      if (note) form.append('note', note);
      if (extra?.photoUri) {
        const compressedUri = await compressImageForUpload(extra.photoUri);
        form.append('photo', { uri: compressedUri, name: 'check-call-issue.jpg', type: 'image/jpeg' });
      }
      if (extra?.category) form.append('category', extra.category);
      if (checkCallLocation?.latitude != null) form.append('latitude', String(checkCallLocation.latitude));
      if (checkCallLocation?.longitude != null) form.append('longitude', String(checkCallLocation.longitude));
      const { checkCall } = await apiUpload(`/api/check-calls/${checkCallId}/respond`, form);
      const updatedCall = normalizeCheckCall(checkCall);
      setCheckCalls(previous => previous.map(item => item.id === checkCallId ? updatedCall : item));
      setActiveCheckCall(null);
      const session = shiftSessions.find(item => item.id === updatedCall.sessionId);
      if (session && !session.bookedOffAt) startCheckCallTimer(session);
      return updatedCall;
    }
    const allCC = await load(KEYS.CHECK_CALLS) || [];
    const cc = allCC.find(c => c.id === checkCallId);
    if (!cc) return;

    const guard = users.find(u => u.id === cc.guardId);
    const site  = sites.find(s => s.id === cc.siteId);

    // Geofence verification
    let outsideGeofence = false;
    let distanceMeters = null;
    if (checkCallLocation && site?.latitude && site?.longitude) {
      distanceMeters = getDistanceFromLatLonInMeters(
        checkCallLocation.latitude,
        checkCallLocation.longitude,
        site.latitude,
        site.longitude
      );
      const maxRadius = site.geofenceRadiusMeters || 500;
      if (distanceMeters != null && distanceMeters > maxRadius) {
        outsideGeofence = true;
      }
    }

    const updated = allCC.map(c =>
      c.id === checkCallId
        ? {
            ...c,
            respondedAt: new Date().toISOString(),
            response,
            note,
            category: extra?.category || null,
            photoUri: extra?.photoUri || null,
            location: checkCallLocation,
            outsideGeofence,
            distanceMeters,
            manuallyLogged: !!extra?.isManual,
            loggedBy: extra?.isManual ? 'Manager' : undefined,
          }
        : c
    );
    await save(KEYS.CHECK_CALLS, updated);
    setCheckCalls(updated);
    setActiveCheckCall(null);

    // Update session count
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    const sessionUpdated = allSessions.map(s =>
      s.id === cc.sessionId
        ? { ...s, checkCallCount: (s.checkCallCount || 0) + 1 }
        : s
    );
    await save(KEYS.SHIFT_SESSIONS, sessionUpdated);
    setShiftSessions(sessionUpdated);

    // If outside geofence, send warning alert to manager
    if (outsideGeofence) {
      await addAlert({
        type: 'geofence_warning',
        severity: 'issue',
        guardId: cc.guardId,
        siteId: cc.siteId,
        title: `⚠️ Out-of-Bounds Check Call — ${guard?.name || 'Guard'}`,
        message: `${guard?.name || 'Guard'} responded ${distanceMeters}m outside the perimeter for ${site?.name || 'Site'}. Geofence limit: ${site?.geofenceRadiusMeters || 500}m.`,
      });
    }

    if (response === 'no') {
      // Alert manager for issue
      const catLabel = extra?.category ? `[${extra.category}] ` : '';
      const callTimeStr = formatTime(new Date());
      await addAlert({
        type: 'check_call_issue',
        severity: 'issue',
        guardId: cc.guardId,
        guardName: guard?.name,
        badgeNumber: guard?.badgeNumber,
        siteId: cc.siteId,
        siteName: site?.name,
        title: `⚠️ Issue at ${callTimeStr} — ${guard?.name || 'Guard'} (${guard?.badgeNumber || '—'})`,
        message: `${catLabel}${guard?.name || 'Guard'} (${guard?.badgeNumber || '—'}) reported an issue at ${site?.name || 'site'} during the ${callTimeStr} check call: ${note || 'No notes provided'}.`,
        note,
        category: extra?.category,
        photoUri: extra?.photoUri,
      });

      await addAuditLog({
        action: 'ISSUE_REPORTED',
        targetName: `${guard?.name} (${site?.name})`,
        details: `Issue reported during check call: ${catLabel}${note || 'No details'}.`,
        severity: 'warning',
      });
    }

    // Schedule next check call
    const session = allSessions.find(s => s.id === cc.sessionId);
    if (session && !session.bookedOffAt) {
      startCheckCallTimer(session);
    }
  }, [users, sites, addAlert, addAuditLog, startCheckCallTimer]);

  // ─── Manual Logs by Manager ───────────────────────────────────────────────
  const addManualCheckCall = useCallback(async ({ guardId, siteId, response = 'yes', note = '' }) => {
    if (API_ENABLED) {
      const { checkCall } = await apiPost('/api/manual-log/check-call', { guardId, response, note });
      const saved = normalizeCheckCall(checkCall);
      setCheckCalls(previous => [saved, ...previous]);
      return saved;
    }
    const allCC = await load(KEYS.CHECK_CALLS) || [];
    const guard = users.find(u => u.id === guardId);
    const site  = sites.find(s => s.id === siteId);
    const now   = new Date().toISOString();

    const newCC = {
      id: `cc_manual_${Date.now()}`,
      guardId,
      siteId,
      firedAt: now,
      respondedAt: now,
      response,
      note,
      manuallyLogged: true,
      loggedBy: 'Manager',
      managerId: currentUser?.id,
      managerName: currentUser?.name,
    };
    const updated = [newCC, ...allCC];
    await save(KEYS.CHECK_CALLS, updated);
    setCheckCalls(updated);

    await addAuditLog({
      action: 'MANUAL_LOG_ENTERED',
      targetName: `${guard?.name || 'Guard'} (${site?.name || 'Site'})`,
      details: `Manager ${currentUser?.name} manually recorded check call (${response === 'yes' ? 'All Okay' : 'Issue'}). Note: ${note || 'None'}.`,
      severity: 'warning',
    });

    return newCC;
  }, [users, sites, currentUser, addAuditLog]);

  const addManualPatrol = useCallback(async ({ guardId, siteId, note = '', startedAt, finishedAt }) => {
    if (API_ENABLED) {
      const { patrol } = await apiPost('/api/manual-log/patrol', { guardId, note, startedAt, finishedAt });
      const saved = normalizePatrol(patrol);
      setPatrolSessions(previous => [saved, ...previous]);
      return saved;
    }
    const allPS = await load(KEYS.PATROL_SESSIONS) || [];
    const guard = users.find(u => u.id === guardId);
    const site  = sites.find(s => s.id === siteId);
    const now   = new Date().toISOString();

    const newPatrol = {
      id: `patrol_manual_${Date.now()}`,
      guardId,
      siteId,
      startedAt: startedAt || now,
      finishedAt: finishedAt || now,
      type: 'scheduled',
      note,
      manuallyLogged: true,
      loggedBy: 'Manager',
      managerId: currentUser?.id,
      managerName: currentUser?.name,
    };
    const updated = [newPatrol, ...allPS];
    await save(KEYS.PATROL_SESSIONS, updated);
    setPatrolSessions(updated);

    await addAuditLog({
      action: 'MANUAL_LOG_ENTERED',
      targetName: `${guard?.name || 'Guard'} (${site?.name || 'Site'})`,
      details: `Manager ${currentUser?.name} manually recorded completed patrol tour. Note: ${note || 'None'}.`,
      severity: 'warning',
    });

    return newPatrol;
  }, [users, sites, currentUser, addAuditLog]);

  // ─── Emergency SOS ────────────────────────────────────────────────────────
  const triggerSOS = useCallback(async ({ location, note } = {}) => {
    if (API_ENABLED) {
      const { alert } = await apiPost('/api/sos/trigger', {
        latitude: location?.latitude,
        longitude: location?.longitude,
        note,
      });
      const saved = { ...normalizeAlert(alert), read: false };
      setAlerts(previous => [saved, ...previous]);
      return saved;
    }
    const guard = currentUser;
    const site = sites.find(s => s.id === guard?.siteId);
    const now = new Date().toISOString();
    const locText = location ? `${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}` : (site?.address || 'Site perimeter');

    const alert = await addAlert({
      type: 'sos',
      severity: 'urgent',
      isUrgent: true,
      guardId: guard?.id,
      siteId: guard?.siteId,
      title: `🚨 SOS EMERGENCY — ${guard?.name}`,
      message: `URGENT: ${guard?.name} (${guard?.badgeNumber || 'Officer'}) triggered an emergency SOS alert at ${site?.name || 'Site'}. Location: ${locText}.`,
      location: locText,
      note: note || '',
      createdAt: now,
    });

    await addAuditLog({
      action: 'SOS_TRIGGERED',
      targetName: `${guard?.name} (${site?.name || 'Unknown Site'})`,
      details: `Emergency SOS triggered by ${guard?.name}. Location: ${locText}. Immediate supervisory response required.`,
      severity: 'urgent',
    });

    return alert;
  }, [currentUser, sites, addAlert, addAuditLog]);

  const expireCheckCall = useCallback(async (cc, session) => {
    if (API_ENABLED) {
      try {
        const { checkCall } = await apiPost('/api/check-calls/expire', { checkCallId: cc.id });
        const saved = normalizeCheckCall(checkCall);
        setCheckCalls(previous => previous.map(item => item.id === saved.id ? saved : item));
        setActiveCheckCall(null);
      } catch (error) {
        if (error.status !== 404) console.warn('[Observant] Check call expiry failed:', error.message);
      }
      return;
    }
    const allCC = await load(KEYS.CHECK_CALLS) || [];
    const existing = allCC.find(c => c.id === cc.id);
    if (!existing || existing.response) return; // already responded

    const updated = allCC.map(c =>
      c.id === cc.id ? { ...c, response: 'missed', respondedAt: null } : c
    );
    await save(KEYS.CHECK_CALLS, updated);
    setCheckCalls(updated);
    setActiveCheckCall(null);

    const guard = users.find(u => u.id === cc.guardId || u._id === cc.guardId);
    const site  = sites.find(s => s.id === cc.siteId || s._id === cc.siteId);
    const guardName = guard ? `${guard.name} (${guard.badgeNumber || 'SG-900'})` : 'Officer';
    const siteName = site ? site.name : 'Assigned Site';

    await addAlert({
      type: 'check_call_missed',
      severity: 'urgent',
      guardId: cc.guardId,
      guardName: guard?.name,
      badgeNumber: guard?.badgeNumber,
      siteId: cc.siteId,
      siteName: site?.name,
      title: `🚨 Missed Check Call — ${guardName} at ${formatTime(new Date(cc.firedAt))}`,
      message: `${guardName} did not respond to the ${formatTime(new Date(cc.firedAt))} check call at ${siteName}. The 10-minute response window has expired. Immediate welfare follow-up recommended.`,
    });

    // Update missed count
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    const sessionUpdated = allSessions.map(s =>
      s.id === session.id
        ? { ...s, missedCheckCalls: (s.missedCheckCalls || 0) + 1 }
        : s
    );
    await save(KEYS.SHIFT_SESSIONS, sessionUpdated);
    setShiftSessions(sessionUpdated);

    // Still schedule next check call for the next hour
    if (!session.bookedOffAt) {
      startCheckCallTimer(session);
    }
  }, [users, sites, addAlert, startCheckCallTimer]);

  const recordManualGuardCheckCall = useCallback(async (response, note = null, extraOrCategory = {}) => {
    // Clear any active pending call timer and active banner
    if (checkCallExpireRef.current) {
      clearTimeout(checkCallExpireRef.current);
      checkCallExpireRef.current = null;
    }
    setActiveCheckCall(null);

    const category = typeof extraOrCategory === 'string' ? extraOrCategory : extraOrCategory?.category || null;
    const photoUri = typeof extraOrCategory === 'object' ? extraOrCategory?.photoUri : null;
    let manualLocation = null;
    try {
      let permission = await Location.getForegroundPermissionsAsync();
      if (permission.status !== 'granted') permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status === 'granted') {
        const position = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        manualLocation = { latitude: position.coords.latitude, longitude: position.coords.longitude };
      }
    } catch (_) { /* Manual check calls remain available when GPS is unavailable. */ }

    if (API_ENABLED) {
      try {
        let result;
        if (photoUri) {
          const form = new FormData();
          form.append('response', response);
          if (note) form.append('note', note);
          if (category) form.append('category', category);
          if (manualLocation) {
            form.append('latitude', String(manualLocation.latitude));
            form.append('longitude', String(manualLocation.longitude));
          }
          const compressed = await compressImageForUpload(photoUri);
          form.append('photo', { uri: compressed, name: 'check-call-issue.jpg', type: 'image/jpeg' });
          result = await apiUpload('/api/check-calls/manual', form);
        } else {
          const body = { response };
          if (note) body.note = note;
          if (category) body.category = category;
          if (manualLocation) {
            body.latitude = manualLocation.latitude;
            body.longitude = manualLocation.longitude;
          }
          result = await apiPost('/api/check-calls/manual', body);
        }
        const saved = normalizeCheckCall(result.checkCall);
        setCheckCalls(previous => [saved, ...previous.filter(item => item.id !== saved.id)]);
        const session = shiftSessions.find(item => item.id === saved.sessionId || (item.guardId === currentUser?.id && !item.bookedOffAt));
        if (session && !session.bookedOffAt) startCheckCallTimer(session);
        return saved;
      } catch (err) {
        // Fallback 1: If Render backend route /api/check-calls/manual is not yet deployed (404),
        // fallback to /api/check-calls/fire + /api/check-calls/:id/respond
        try {
          const fireRes = await apiPost('/api/check-calls/fire', {});
          const firedId = fireRes?.checkCall?._id || fireRes?.checkCall?.id;
          if (firedId) {
            const noteText = category ? `[${category}]${note ? ' ' + note : ''}` : note;
            let respRes;
            if (photoUri) {
              const form = new FormData();
              form.append('response', response);
              if (noteText) form.append('note', noteText);
              const compressed = await compressImageForUpload(photoUri);
              form.append('photo', { uri: compressed, name: 'check-call-issue.jpg', type: 'image/jpeg' });
              respRes = await apiUpload(`/api/check-calls/${firedId}/respond`, form);
            } else {
              respRes = await apiPost(`/api/check-calls/${firedId}/respond`, { response, note: noteText || undefined });
            }
            const saved = normalizeCheckCall(respRes.checkCall);
            setCheckCalls(previous => [saved, ...previous.filter(item => item.id !== saved.id)]);
            const currentUserId = String(currentUser?.id || currentUser?._id || '');
            const session = shiftSessions.find(item => item.id === saved.sessionId || (String(item.guardId) === currentUserId && !item.bookedOffAt));
            if (session && !session.bookedOffAt) startCheckCallTimer(session);
            return saved;
          }
        } catch (fireErr) {
          console.warn('Fire fallback failed:', fireErr);
        }
        // Fallback 2: Fall through to local save below so the guard is NEVER blocked by network/route issues
      }
    }
    const currentUserId = String(currentUser?.id || currentUser?._id || '');
    const now = new Date().toISOString();
    let session = shiftSessions.find(item => (String(item.guardId) === currentUserId) && !item.bookedOffAt);
    if (!session) {
      const fallbackSiteId = currentUser?.siteId || sites[0]?.id || 's1';
      session = {
        id: `sess_manual_${Date.now()}`,
        guardId: currentUserId,
        siteId: fallbackSiteId,
        bookedOnAt: now,
      };
    }
    const guard = users.find(u => u.id === currentUser?.id) || currentUser;
    const site = sites.find(s => s.id === session.siteId);

    let manualLoc = null;
    try {
      const perm = await Location.getForegroundPermissionsAsync();
      if (perm.status === 'granted') {
        const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        manualLoc = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          altitude: pos.coords.altitude != null ? Math.round(pos.coords.altitude * 10) / 10 : null,
          accuracy: pos.coords.accuracy != null ? Math.round(pos.coords.accuracy) : null,
          what3words: getWhat3WordsSync(pos.coords.latitude, pos.coords.longitude),
        };
        recordMovementBreadcrumb(currentUserId, manualLoc);
      }
    } catch (_) {}

    const saved = {
      id: `cc_${Date.now()}`,
      sessionId: session.id,
      guardId: currentUser.id,
      guardName: guard?.name,
      siteId: session.siteId,
      siteName: site?.name,
      firedAt: now,
      scheduledFor: now,
      respondedAt: now,
      expiresAt: now,
      response,
      note,
      category,
      photoUri,
      photoUrl: photoUri,
      location: manualLoc,
      isManualLog: true,
      manuallyLogged: false,
    };
    const all = await load(KEYS.CHECK_CALLS) || [];
    await save(KEYS.CHECK_CALLS, [saved, ...all]);
    setCheckCalls(previous => [saved, ...previous]);

    if (response === 'no') {
      const guardLabel = guard?.name ? `${guard.name} (${guard.badgeNumber || 'SG-900'})` : 'Guard';
      await addAlert({
        type: 'check_call_issue',
        severity: 'issue',
        title: `⚠️ Check Call Issue — ${guardLabel}`,
        message: `${guardLabel} reported an issue at ${site?.name || 'Site'}: ${note || category || 'No details provided'}.`,
        note,
        category,
        photoUri,
        photoUrl: photoUri,
        location: manualLoc,
        siteId: session.siteId,
        guardId: currentUser?.id,
        guardName: guard?.name,
        badgeNumber: guard?.badgeNumber,
        siteName: site?.name,
      });
    }

    // Schedule next automatic check call for 1 hour from now
    startCheckCallTimer(session);
    return saved;
  }, [currentUser, users, sites, shiftSessions, addAlert, startCheckCallTimer]);

  // ─── Patrol Timers ────────────────────────────────────────────────────────
  const scheduleNextPatrolTimer = useCallback((session, lastPatrolEndTime) => {
    if (patrolTimerRef.current) clearTimeout(patrolTimerRef.current);
    if (antiIdleTimerRef.current) clearTimeout(antiIdleTimerRef.current);

    // In API mode, the backend worker schedules and pushes patrol prompts.
    // Client timers stop while iOS backgrounds the app, so don't create a
    // competing local-only prompt that the server cannot acknowledge.
    if (API_ENABLED) return;

    const base = lastPatrolEndTime ? new Date(lastPatrolEndTime) : new Date();
    // Schedule next patrol at the beginning of the following hour (e.g. 8:10 -> 9:00:00)
    const nextPatrolAt = new Date(base);
    nextPatrolAt.setHours(nextPatrolAt.getHours() + 1, 0, 0, 0);
    const antiIdleDelay = ANTI_IDLE_MIN_MS + Math.random() * (ANTI_IDLE_MAX_MS - ANTI_IDLE_MIN_MS);

    // Anti-idle: random prompt between 10-30 min after the last patrol (or shift start).
    antiIdleTimerRef.current = setTimeout(() => {
      setAntiIdlePrompt(true);
      logRandomPrompt(session.guardId, session.id, new Date(Date.now() + CHECK_CALL_WINDOW_MS).toISOString());
    }, antiIdleDelay);

    // Next full patrol due
    const fullDelay = nextPatrolAt.getTime() - Date.now();
    if (fullDelay > 0) {
      patrolTimerRef.current = setTimeout(() => {
        // If anti-idle prompt was ignored, this is the "required" patrol
        // The prompt already fired; this just clears any remaining prompt
        setAntiIdlePrompt(prev => prev); // keep if still showing
      }, fullDelay);
    }
  }, []);

  const logRandomPrompt = useCallback(async (guardId, sessionId, expiresAt) => {
    const log = {
      id: `rpl_${Date.now()}`,
      guardId,
      sessionId,
      triggeredAt: new Date().toISOString(),
      responded: false,
      respondedAt: null,
      expiresAt,
    };
    const all = await load(KEYS.RANDOM_PROMPT_LOGS) || [];
    const updated = [...all, log];
    await save(KEYS.RANDOM_PROMPT_LOGS, updated);
    setRandomPromptLogs(updated);
    return log;
  }, []);

  const dismissAntiIdlePrompt = useCallback(() => setAntiIdlePrompt(false), []);

  // ─── Patrol: Start ────────────────────────────────────────────────────────
  const startPatrol = useCallback(async (guardId, siteId, sessionId) => {
    if (API_ENABLED) {
      const pending = [...randomPromptLogs].reverse().find(log => !log.responded && !log.managerAlerted && log.sessionId === sessionId && (!log.expiresAt || new Date(log.expiresAt).getTime() > Date.now()));
      const { patrol } = await apiPost('/api/patrols/start', { triggeredByAntiIdle: antiIdlePrompt });
      const saved = normalizePatrol(patrol);
      setPatrolSessions(previous => [saved, ...previous.filter(item => item.id !== saved.id)]);
      setActivePatrol(saved);
      setAntiIdlePrompt(false);
      if (pending) {
        setRandomPromptLogs(previous => previous.map(log => log.id === pending.id ? { ...log, responded: true, respondedAt: new Date().toISOString() } : log));
      }
      return saved;
    }
    if (antiIdleTimerRef.current) clearTimeout(antiIdleTimerRef.current);
    if (patrolTimerRef.current)   clearTimeout(patrolTimerRef.current);
    setAntiIdlePrompt(false);

    // Mark random prompt as responded if it was pending
    const allLogs = await load(KEYS.RANDOM_PROMPT_LOGS) || [];
    const updatedLogs = allLogs.map(l =>
      l.sessionId === sessionId && !l.responded
        ? { ...l, responded: true, respondedAt: new Date().toISOString() }
        : l
    );
    await save(KEYS.RANDOM_PROMPT_LOGS, updatedLogs);
    setRandomPromptLogs(updatedLogs);

    const patrol = {
      id: `ps_${Date.now()}`,
      guardId,
      siteId,
      sessionId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      checkpointsCaptured: [],
      assignedCheckpointIds: getTodayRoster(guardId, siteId)?.checkpointIds || [],
      missingCheckpoints: [],
      status: 'in_progress',
    };

    const all = await load(KEYS.PATROL_SESSIONS) || [];
    const updated = [...all, patrol];
    await save(KEYS.PATROL_SESSIONS, updated);
    setPatrolSessions(updated);
    setActivePatrol(patrol);
    return patrol;
  }, [antiIdlePrompt, randomPromptLogs, getTodayRoster]);

  // ─── Patrol: Capture Checkpoint Photo ─────────────────────────────────────
  const captureCheckpoint = useCallback(async (patrolId, checkpointId, photoUri, nfcTagId = null, location = null) => {
    if (API_ENABLED) {
      const form = new FormData();
      form.append('checkpointId', checkpointId);
      if (photoUri) {
        const compressedUri = await compressImageForUpload(photoUri);
        form.append('photo', { uri: compressedUri, name: `checkpoint-${checkpointId}.jpg`, type: 'image/jpeg' });
      }
      if (nfcTagId) form.append('nfcTagId', nfcTagId);
      if (location?.latitude != null) form.append('latitude', String(location.latitude));
      if (location?.longitude != null) form.append('longitude', String(location.longitude));
      try {
        const { patrol } = await apiUpload(`/api/patrols/${patrolId}/capture`, form);
        const saved = normalizePatrol(patrol);
        setPatrolSessions(previous => previous.map(item => item.id === saved.id ? saved : item));
        setPatrolCaptures(saved.captures || []);
        setActivePatrol(saved);
        return saved.captures?.[saved.captures.length - 1];
      } catch (err) {
        console.warn('[Patrol] Live upload failed, saving evidence locally so guard never has to retake:', err.message);
        // Fall through to local offline storage below so photo is NEVER lost!
      }
    }
    const capture = {
      id: `pc_${Date.now()}`,
      patrolId,
      checkpointId,
      photoUri,
      nfcTagId,
      nfcVerifiedAt: nfcTagId ? new Date().toISOString() : null,
      capturedAt: new Date().toISOString(),
      latitude: location?.latitude ?? null,
      longitude: location?.longitude ?? null,
      altitude: location?.altitude ?? null,
      what3words: location?.what3words ?? (location?.latitude ? getWhat3WordsSync(location.latitude, location.longitude) : null),
      syncPending: API_ENABLED,
    };
    if (location && currentUser?.id) {
      recordMovementBreadcrumb(currentUser.id, capture);
    }

    const allCaptures = await load(KEYS.PATROL_CAPTURES) || [];
    const existing = allCaptures.findIndex(item => item.patrolId === patrolId && item.checkpointId === checkpointId);
    const updated = existing < 0
      ? [...allCaptures, capture]
      : allCaptures.map((item, index) => index === existing ? {
          ...item,
          photoUri: photoUri || item.photoUri || null,
          nfcTagId: nfcTagId || item.nfcTagId || null,
          nfcVerifiedAt: nfcTagId ? new Date().toISOString() : item.nfcVerifiedAt || null,
          capturedAt: capture.capturedAt,
          latitude: location?.latitude ?? item.latitude ?? null,
          longitude: location?.longitude ?? item.longitude ?? null,
        } : item);
    await save(KEYS.PATROL_CAPTURES, updated);
    setPatrolCaptures(updated);

    // Update active patrol — embed capture into patrol.captures AND add to checkpointsCaptured
    const allPatrols = await load(KEYS.PATROL_SESSIONS) || [];
    const updatedPatrols = allPatrols.map(p => {
      if (p.id !== patrolId) return p;
      const existingCaptures = p.captures || [];
      const capIdx = existingCaptures.findIndex(c => c.checkpointId === checkpointId);
      const newCaptures = capIdx < 0
        ? [...existingCaptures, capture]
        : existingCaptures.map((c, i) => i === capIdx ? { ...c, ...capture } : c);
      const alreadyCaptured = (p.checkpointsCaptured || []).includes(checkpointId);
      return {
        ...p,
        captures: newCaptures,
        checkpointsCaptured: alreadyCaptured
          ? p.checkpointsCaptured
          : [...(p.checkpointsCaptured || []), checkpointId],
      };
    });
    await save(KEYS.PATROL_SESSIONS, updatedPatrols);
    setPatrolSessions(updatedPatrols);

    const current = updatedPatrols.find(p => p.id === patrolId);
    setActivePatrol(current || null);

    return capture;
  }, []);

  // ─── Patrol: Finish ───────────────────────────────────────────────────────
  const finishPatrol = useCallback(async (patrolId, forceFinish = false, exceptionDescription = '', stepCount = 0) => {
    if (API_ENABLED) {
      try {
        const localCaptures = await load(KEYS.PATROL_CAPTURES) || [];
        const pendingCaptures = localCaptures.filter(capture => capture.patrolId === patrolId && capture.syncPending);
        let latestSaved = null;
        for (const capture of pendingCaptures) {
          const form = new FormData();
          const checkpointId = String(capture.checkpointId?._id || capture.checkpointId?.id || capture.checkpointId || '');
          form.append('checkpointId', checkpointId);
          if (capture.nfcTagId) form.append('nfcTagId', capture.nfcTagId);
          if (/^(file|content):\/\//i.test(String(capture.photoUri || ''))) {
            const compressedUri = await compressImageForUpload(capture.photoUri);
            form.append('photo', { uri: compressedUri, name: `checkpoint-${checkpointId}.jpg`, type: 'image/jpeg' });
          }
          if (capture.latitude != null) form.append('latitude', String(capture.latitude));
          if (capture.longitude != null) form.append('longitude', String(capture.longitude));
          const uploaded = await apiUpload(`/api/patrols/${patrolId}/capture`, form);
          latestSaved = normalizePatrol(uploaded.patrol);
        }
        if (pendingCaptures.length) {
          const synced = localCaptures.map(capture => capture.patrolId === patrolId ? { ...capture, syncPending: false } : capture);
          await save(KEYS.PATROL_CAPTURES, synced);
          if (latestSaved) {
            setPatrolSessions(previous => previous.map(item => item.id === latestSaved.id ? latestSaved : item));
            setPatrolCaptures(latestSaved.captures || []);
            setActivePatrol(latestSaved);
          }
        }
        const { patrol } = await apiPost(`/api/patrols/${patrolId}/finish`, {
          forceFinish,
          managerNote: String(exceptionDescription || '').trim(),
          stepCount: Math.max(0, parseInt(stepCount, 10) || 0),
        });
        const saved = normalizePatrol(patrol);
        setPatrolSessions(previous => previous.map(item => item.id === saved.id ? saved : item));
        setActivePatrol(null);
        setPatrolCaptures(saved.captures || []);
        return { incomplete: false, patrol: saved };
      } catch (error) {
        if (error.status === 422) {
          let latest = activePatrol;
          try {
            const detail = await apiGet(`/api/patrols/${patrolId}`);
            latest = normalizePatrol(detail.patrol);
            setPatrolSessions(previous => previous.map(item => item.id === latest.id ? latest : item));
            setPatrolCaptures(latest.captures || []);
            setActivePatrol(latest);
          } catch (_) { /* Keep the server's precise missing list if refresh is unavailable. */ }
          return { incomplete: true, serverAuthoritative: true, missing: error.missingCheckpointIds || [], missingNames: error.missingCheckpointNames || [], patrol: latest };
        }
        // Network error — check if server already completed this patrol
        if (error.message?.includes('Cannot reach')) {
          try {
            const detail = await apiGet(`/api/patrols/${patrolId}`);
            const serverPatrol = normalizePatrol(detail.patrol);
            if (serverPatrol.status === 'complete' || serverPatrol.status === 'incomplete') {
              // Server already has it finished — clear locally
              setPatrolSessions(previous => previous.map(item => item.id === serverPatrol.id ? serverPatrol : item));
              setActivePatrol(null);
              setPatrolCaptures(serverPatrol.captures || []);
              return { incomplete: false, patrol: serverPatrol };
            }
          } catch (_) { /* Server truly unreachable */ }
        }
        throw error;
      }
    }
    const allPatrols = await load(KEYS.PATROL_SESSIONS) || [];
    const patrol = allPatrols.find(p => p.id === patrolId);
    if (!patrol) return;

    const rosterCheckpointIds = getTodayRoster(patrol.guardId, patrol.siteId)?.checkpointIds || [];
    const assignedIds = Array.isArray(patrol.assignedCheckpointIds) ? patrol.assignedCheckpointIds : rosterCheckpointIds;
    const siteCheckpoints = checkpoints.filter(cp => cp.siteId === patrol.siteId && (cp.required || cp.nfcRequired) && (!Array.isArray(assignedIds) || assignedIds.includes(cp.id)));
    const capturesForPatrol = (await load(KEYS.PATROL_CAPTURES) || []).filter(capture => capture.patrolId === patrolId);
    const missing = siteCheckpoints.filter(cp => {
      const capture = capturesForPatrol.find(item => item.checkpointId === cp.id);
      return !capture || (cp.required && !capture.photoUri) || (cp.nfcRequired && !capture.nfcVerifiedAt);
    }).map(cp => cp.id);

    if (missing.length > 0 && !forceFinish) {
      return { incomplete: true, missing, patrol };
    }

    const now = new Date().toISOString();
    const updatedPatrols = allPatrols.map(p =>
      p.id === patrolId
          ? { ...p, finishedAt: now, managerNote: missing.length > 0 ? String(exceptionDescription || '').trim() : p.managerNote || null, missingCheckpoints: missing, status: missing.length > 0 ? 'incomplete' : 'complete', stepCount: Math.max(0, parseInt(stepCount, 10) || 0) }
        : p
    );
    await save(KEYS.PATROL_SESSIONS, updatedPatrols);
    setPatrolSessions(updatedPatrols);
    setActivePatrol(null);

    // Update session patrol count
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    const updatedSessions = allSessions.map(s =>
      s.id === patrol.sessionId
        ? { ...s, patrolCount: (s.patrolCount || 0) + 1 }
        : s
    );
    await save(KEYS.SHIFT_SESSIONS, updatedSessions);
    setShiftSessions(updatedSessions);

    if (missing.length > 0) {
      const guard = users.find(u => u.id === patrol.guardId);
      const site  = sites.find(s => s.id === patrol.siteId);
      await addAlert({
        type: 'patrol_incomplete',
        guardId: patrol.guardId,
        siteId: patrol.siteId,
        message: `⚠️ ${guard?.name || 'Guard'} finished patrol at ${site?.name || 'site'} with ${missing.length} checkpoint(s) missing. ${String(exceptionDescription || '').trim()}`,
      });
    }

    // Schedule next patrol from now
    const session = allSessions.find(s => s.id === patrol.sessionId);
    if (session && !session.bookedOffAt) {
      scheduleNextPatrolTimer(session, now);
    }

    return { incomplete: false, patrol: updatedPatrols.find(p => p.id === patrolId) };
  }, [checkpoints, users, sites, addAlert, scheduleNextPatrolTimer, activePatrol, getTodayRoster]);

  // ─── Shift-end warning ────────────────────────────────────────────────────
  const startShiftEndTimer = useCallback((session) => {
    if (!session.scheduledEnd) return;
    if (shiftEndTimerRef.current) clearTimeout(shiftEndTimerRef.current);

    const [h, m] = session.scheduledEnd.split(':').map(Number);
    const endTime = new Date();
    endTime.setHours(h, m, 0, 0);
    if (endTime < new Date()) endTime.setDate(endTime.getDate() + 1); // next day for night shifts
    const warnAt = endTime.getTime() - SHIFT_END_WARN_MS;
    const delay = warnAt - Date.now();
    if (delay > 0) {
      shiftEndTimerRef.current = setTimeout(() => setShiftEndWarning(true), delay);
    }
  }, []);

  // ─── Rehydrate timers when app comes to foreground ────────────────────────
  const rehydrateTimers = useCallback(async () => {
    if (!currentUser || currentUser.role !== 'guard') return;
    const allSessions = await load(KEYS.SHIFT_SESSIONS) || [];
    const active = allSessions.find(s => s.guardId === currentUser.id && !s.bookedOffAt);
    if (!active) return;
    startCheckCallTimer(active);
    startShiftEndTimer(active);
    const lastPatrol = [...patrolSessions]
      .filter(p => p.sessionId === active.id && p.finishedAt)
      .sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt))[0];
    if (lastPatrol?.finishedAt) scheduleNextPatrolTimer(active, lastPatrol.finishedAt);
  }, [currentUser, patrolSessions, startCheckCallTimer, startShiftEndTimer, scheduleNextPatrolTimer]);

  // ─── Roster management ────────────────────────────────────────────────────
  const publishRoster = useCallback(async (rosterData) => {
    if (API_ENABLED) {
        const { roster } = await apiPost('/api/rosters', rosterData);
      const saved = normalizeRoster(roster);
      setRosters(previous => [saved, ...previous.filter(item => {
        const sameGuard = String(item.guardId?._id || item.guardId?.id || item.guardId || '') === String(saved.guardId?._id || saved.guardId?.id || saved.guardId || '');
        const sameSite  = String(item.siteId?._id || item.siteId?.id || item.siteId || '') === String(saved.siteId?._id || saved.siteId?.id || saved.siteId || '');
        const sameWeek  = item.weekStartDate === saved.weekStartDate;
        return !(sameGuard && sameSite && sameWeek);
      })]);
      return saved;
    }
    const all = await load(KEYS.SHIFT_ROSTERS) || [];
    const existing = all.findIndex(r =>
      String(r.guardId || '') === String(rosterData.guardId || '') &&
      String(r.siteId || '') === String(rosterData.siteId || '') &&
      r.weekStartDate === rosterData.weekStartDate
    );
    let updated;
    if (existing >= 0) {
      updated = all.map((r, i) => i === existing ? { ...r, ...rosterData, updatedAt: new Date().toISOString() } : r);
    } else {
      updated = [...all, { id: `ro_${Date.now()}`, createdAt: new Date().toISOString(), ...rosterData }];
    }
    await save(KEYS.SHIFT_ROSTERS, updated);
    setRosters(updated);
    return updated;
  }, []);

  const respondToRoster = useCallback(async (rosterId, status) => {
    if (!['accepted', 'declined'].includes(status)) throw new Error('Invalid shift response.');
    if (API_ENABLED) {
      const { roster } = await apiPatch(`/api/rosters/${rosterId}/acceptance`, { status });
      const saved = normalizeRoster(roster);
      setRosters(previous => previous.map(item => String(item.id || item._id) === String(rosterId) ? saved : item));
      return saved;
    }
    const updated = (await load(KEYS.SHIFT_ROSTERS) || []).map(item => String(item.id || item._id) === String(rosterId)
      ? { ...item, acceptanceStatus: status, acceptanceUpdatedAt: new Date().toISOString() } : item);
    await save(KEYS.SHIFT_ROSTERS, updated);
    setRosters(updated);
    return updated.find(item => String(item.id || item._id) === String(rosterId));
  }, []);

  const refreshRosters = useCallback(async () => {
    if (API_ENABLED) {
      const result = await apiGet('/api/rosters');
      const refreshed = (result.rosters || []).map(normalizeRoster);
      setRosters(refreshed);
      return refreshed;
    }
    const refreshed = await load(KEYS.SHIFT_ROSTERS) || [];
    setRosters(refreshed);
    return refreshed;
  }, []);

  const saveRosterTemplate = useCallback(async (template) => {
    if (API_ENABLED) {
      const { template: saved } = await apiPost('/api/rosters/templates', template);
      const normalized = normalizeRosterTemplate(saved);
      setRosterTemplates(previous => [...previous, normalized]);
      return normalized;
    }
    const all = await load(KEYS.ROSTER_TEMPLATES) || [];
    const updated = [...all, { id: `rt_${Date.now()}`, createdAt: new Date().toISOString(), ...template }];
    await save(KEYS.ROSTER_TEMPLATES, updated);
    setRosterTemplates(updated);
    return updated[updated.length - 1];
  }, []);

  const deleteRosterTemplate = useCallback(async (templateId) => {
    if (API_ENABLED) {
      await apiDelete(`/api/rosters/templates/${templateId}`);
      setRosterTemplates(previous => previous.filter(item => String(item.id || item._id || '') !== String(templateId)));
      return;
    }
    const all = await load(KEYS.ROSTER_TEMPLATES) || [];
    const updated = all.filter(t => t.id !== templateId);
    await save(KEYS.ROSTER_TEMPLATES, updated);
    setRosterTemplates(updated);
  }, []);

  // ─── Alerts ───────────────────────────────────────────────────────────────
  const markAlertRead = useCallback(async (alertId) => {
    if (API_ENABLED) {
      await apiPatch(`/api/alerts/${alertId}/read`, {});
      setAlerts(previous => previous.map(alert => alert.id === alertId ? { ...alert, read: true } : alert));
      return;
    }
    const all = await load(KEYS.ALERTS) || [];
    const updated = all.map(a => a.id === alertId ? { ...a, read: true } : a);
    await save(KEYS.ALERTS, updated);
    setAlerts(updated);
  }, []);

  const markAllAlertsRead = useCallback(async () => {
    if (API_ENABLED) {
      await apiPatch('/api/alerts/read-all', {});
      setAlerts(previous => previous.map(alert => ({ ...alert, read: true })));
      return;
    }
    const all = await load(KEYS.ALERTS) || [];
    const updated = all.map(a => ({ ...a, read: true }));
    await save(KEYS.ALERTS, updated);
    setAlerts(updated);
  }, []);

  // Dismiss: marks as read on server AND removes from local state so it never re-appears
  const dismissAlert = useCallback(async (alertId) => {
    setAlerts(previous => previous.filter(alert => alert.id !== alertId));
    if (API_ENABLED) {
      await apiPatch(`/api/alerts/${alertId}/read`, {}).catch(() => {});
    } else {
      const all = await load(KEYS.ALERTS) || [];
      await save(KEYS.ALERTS, all.filter(a => a.id !== alertId));
    }
  }, []);

  const acknowledgeAlert = useCallback(async (alertId, note = 'Okay, noted') => {
    const cleanNote = String(note || 'Okay, noted').trim() || 'Okay, noted';
    const nowIso = new Date().toISOString();
    if (API_ENABLED) {
      const data = await apiPatch(`/api/alerts/${alertId}/acknowledge`, { note: cleanNote });
      const updatedAlert = data?.alert;
      setAlerts(previous => previous.map(alert => (
        alert.id === alertId
          ? {
              ...alert,
              read: true,
              acknowledgedAt: updatedAlert?.acknowledgedAt || nowIso,
              acknowledgedNote: updatedAlert?.acknowledgedNote || cleanNote,
            }
          : alert
      )));
      return updatedAlert;
    }
    const all = await load(KEYS.ALERTS) || [];
    const updated = all.map(a => a.id === alertId ? { ...a, read: true, acknowledgedAt: nowIso, acknowledgedNote: cleanNote } : a);
    await save(KEYS.ALERTS, updated);
    setAlerts(updated);
    return null;
  }, []);

  // ─── Checkpoint config ────────────────────────────────────────────────────
  const saveCheckpoints = useCallback(async (newCheckpoints) => {
    if (API_ENABLED) {
      const existingIds = new Set(checkpoints.map(item => item.id));
      const nextIds = new Set(newCheckpoints.map(item => item.id));
      const saved = [];
      for (const checkpoint of newCheckpoints) {
        if (existingIds.has(checkpoint.id)) {
          const { checkpoint: updated } = await apiPatch(`/api/patrols/checkpoints/${checkpoint.id}`, checkpoint);
          saved.push(normalizeCheckpoint(updated));
        } else {
          const { checkpoint: created } = await apiPost('/api/patrols/checkpoints', checkpoint);
          saved.push(normalizeCheckpoint(created));
        }
      }
      for (const checkpoint of checkpoints) {
        if (!nextIds.has(checkpoint.id)) await apiDelete(`/api/patrols/checkpoints/${checkpoint.id}`);
      }
      setCheckpoints(saved);
      return;
    }
    await save(KEYS.PATROL_CHECKPOINTS, newCheckpoints);
    setCheckpoints(newCheckpoints);
  }, [checkpoints]);

  // ─── Users management ─────────────────────────────────────────────────────
  const refreshUsers = useCallback(async () => {
    if (API_ENABLED) {
      const { users: remoteUsers } = await apiGet('/api/users');
      const normalized = (remoteUsers || []).map(normalizeUser);
      setUsers(normalized);
      return normalized;
    }
    const u = await load(KEYS.USERS);
    setUsers(u || []);
  }, []);

  const refreshSites = useCallback(async () => {
    if (API_ENABLED) {
      const { sites: remoteSites } = await apiGet('/api/sites');
      const normalized = (remoteSites || []).map(normalizeSite);
      setSites(normalized);
      return normalized;
    }
    return undefined;
  }, []);

  const saveNotificationPreferences = useCallback(async (updates) => {
    if (API_ENABLED) {
      const result = await apiPatch('/api/users/me/notification-preferences', updates);
      const preferences = result.notificationPreferences || updates;
      setCurrentUser(previous => previous ? { ...previous, notificationPreferences: preferences } : previous);
      setUsers(previous => previous.map(user => String(user.id || user._id) === String(currentUser?.id || currentUser?._id)
        ? { ...user, notificationPreferences: preferences }
        : user));
      return { success: true, notificationPreferences: preferences, emailDeliveryConfigured: result.emailDeliveryConfigured };
    }
    const preferences = { ...(currentUser?.notificationPreferences || {}), ...updates };
    const updatedUser = { ...currentUser, notificationPreferences: preferences };
    setCurrentUser(updatedUser);
    setUsers(previous => previous.map(user => String(user.id || user._id) === String(currentUser?.id || currentUser?._id) ? updatedUser : user));
    const allUsers = await load(KEYS.USERS) || [];
    await save(KEYS.USERS, allUsers.map(user => String(user.id || user._id) === String(currentUser?.id || currentUser?._id) ? updatedUser : user));
    return { success: true, notificationPreferences: preferences, emailDeliveryConfigured: false };
  }, [currentUser]);

  const getGuardRosters = useCallback((guardId, weekStartDate) => {
    const targetGid = String(guardId || '');
    return (rosters || []).filter(r => {
      const rGid = String(r.guardId?._id || r.guardId?.id || r.guardId || '');
      if (rGid !== targetGid) return false;
      if (weekStartDate) return r.weekStartDate === weekStartDate;
      return true;
    });
  }, [rosters]);

  const getGuardTodayShifts = useCallback((guardId) => {
    const day = todayKey();
    const targetGid = String(guardId || '');
    const guardRosters = (rosters || []).filter(r => {
      const rGid = String(r.guardId?._id || r.guardId?.id || r.guardId || '');
      return rGid === targetGid;
    });
    const currentWeek = guardRosters.filter(r => isThisWeek(r.weekStartDate));
    const currentSites = new Set(currentWeek.map(r => String(r.siteId?._id || r.siteId?.id || r.siteId || '')));
    const recurringBySite = new Map();
    guardRosters.filter(r => r.recurringWeekly && !isThisWeek(r.weekStartDate)).forEach(r => {
      const siteKey = String(r.siteId?._id || r.siteId?.id || r.siteId || '');
      if (!currentSites.has(siteKey) && (!recurringBySite.has(siteKey) || String(r.weekStartDate) > String(recurringBySite.get(siteKey).weekStartDate))) recurringBySite.set(siteKey, r);
    });
    const gRosters = [...currentWeek, ...recurringBySite.values()];

    const assignedShifts = [];

    gRosters.forEach(r => {
      const shift = r.days?.[day];
      if (shift && (shift.start || shift.end)) {
        const siteIdStr = String(r.siteId?._id || r.siteId?.id || r.siteId || '');
        const matchedSite = (sites || []).find(s => String(s.id || s._id) === siteIdStr);
        const session = (shiftSessions || []).find(s =>
          String(s.guardId?._id || s.guardId?.id || s.guardId || '') === targetGid &&
          String(s.siteId?._id || s.siteId?.id || s.siteId || '') === siteIdStr &&
          !s.bookedOffAt
        );

        assignedShifts.push({
          id: `shift_${r.id || r._id}_${day}`,
          rosterId: r.id || r._id,
          siteId: siteIdStr,
          site: matchedSite || { id: siteIdStr, name: 'Assigned Site' },
          siteName: matchedSite?.name || r.siteId?.name || 'Assigned Site',
          siteAddress: matchedSite?.address || r.siteId?.address || '',
          what3words: matchedSite?.what3words || r.siteId?.what3words || '',
          latitude: matchedSite?.latitude ?? r.siteId?.latitude,
          longitude: matchedSite?.longitude ?? r.siteId?.longitude,
          start: shift.start,
          end: shift.end,
          acceptanceStatus: r.acceptanceStatus || 'accepted',
          status: session ? 'Active (On Shift)' : 'Scheduled',
          activeSession: session || null,
        });
      }
    });

    return assignedShifts;
  }, [rosters, sites, shiftSessions]);

  // ─── Computed helpers ─────────────────────────────────────────────────────
  const getGuardActiveSession = useCallback((guardId) =>
    (shiftSessions || []).find(s => s && String(s.guardId?._id || s.guardId?.id || s.guardId || '') === String(guardId || '') && !s.bookedOffAt) || null,
  [shiftSessions]);

  const getTodayCheckCalls = useCallback((guardId) => {
    const today = todayDateStr();
    return (checkCalls || []).filter(cc =>
      cc && String(cc.guardId?._id || cc.guardId?.id || cc.guardId || '') === String(guardId || '') &&
      (cc.firedAt ? String(cc.firedAt).startsWith(today) : false)
    );
  }, [checkCalls]);

  const getTodayPatrols = useCallback((guardId) => {
    const today = todayDateStr();
    return (patrolSessions || []).filter(ps =>
      ps && String(ps.guardId?._id || ps.guardId?.id || ps.guardId || '') === String(guardId || '') &&
      (ps.startedAt ? String(ps.startedAt).startsWith(today) : false)
    );
  }, [patrolSessions]);

  const getUnreadAlerts = useCallback((managerId) => {
    try {
      const mgr = (users || []).find(u => String(u?.id || u?._id || '') === String(managerId || ''));
      if (!mgr) return [];
      if (mgr.role === 'admin' || mgr.role === 'superadmin') {
        return (alerts || []).filter(a => a && !a.read);
      }
      const rawSites = [
        ...(Array.isArray(mgr.siteIds) ? mgr.siteIds : []),
        ...(Array.isArray(mgr.managedSiteIds) ? mgr.managedSiteIds : []),
        ...(mgr.siteId ? [mgr.siteId] : []),
      ];
      const siteSet = new Set(rawSites.map(s => String(s?.id || s?._id || s || '')));
      return (alerts || []).filter(a => {
        if (!a || a.read) return false;
        const aSite = String(a.siteId?.id || a.siteId?._id || a.siteId || '');
        return siteSet.size === 0 || siteSet.has(aSite);
      });
    } catch (err) {
      console.warn('[getUnreadAlerts] Non-fatal alert error:', err);
      return [];
    }
  }, [alerts, users]);

  const getSiteCheckpoints = useCallback((siteId) =>
    checkpoints.filter(cp => {
      const cpSiteId = String(cp.siteId?._id || cp.siteId?.id || cp.siteId || '');
      const targetId = String(siteId?._id || siteId?.id || siteId || '');
      return cpSiteId && targetId && cpSiteId === targetId;
    }).sort((a, b) => a.order - b.order),
  [checkpoints]);

  const getPatrolCaptures = useCallback((patrolId) =>
    patrolCaptures.filter(pc => pc.patrolId === patrolId),
  [patrolCaptures]);

  const getWeekRosters = useCallback((weekStartDate) =>
    rosters.filter(r => r.weekStartDate === weekStartDate),
  [rosters]);

  const getGuardRoster = useCallback((guardId, weekStartDate) =>
    rosters.find(r => {
      const rGid = String(r.guardId?._id || r.guardId?.id || r.guardId || '');
      const matchGid = rGid === String(guardId || '');
      if (!matchGid) return false;
      if (weekStartDate) return r.weekStartDate === weekStartDate;
      return true;
    }) || null,
  [rosters]);

  const value = {
    // Auth
    currentUser, authLoading, login, logout, createSite, updateSite, editSite: updateSite, deleteSite, deleteAccount,
    updatePassword, resetPasswordWithCode,
    // Reference data
    users, sites, checkpoints, refreshUsers, refreshSites, saveNotificationPreferences,
    // Super Admin Account Management & Audit
    auditLogs, addAuditLog, createUser, updateUser, toggleUserStatus, deleteUser,
    // Geographic Movement & Telemetry
    guardMovements, recordMovementBreadcrumb, getGuardMovementTrail,
    // Sessions
    shiftSessions, getGuardActiveSession, bookOn, bookOff, editShift,
    // Check calls
    checkCalls, activeCheckCall, respondToCheckCall, recordManualGuardCheckCall,
    getTodayCheckCalls, addManualCheckCall,
    // Patrol
    patrolSessions, activePatrol, antiIdlePrompt, dismissAntiIdlePrompt,
    startPatrol, captureCheckpoint, finishPatrol, getTodayPatrols,
    getPatrolCaptures, getSiteCheckpoints,
    randomPromptLogs, addManualPatrol,
    // Emergency SOS
    triggerSOS,
    // Shift end
    shiftEndWarning, setShiftEndWarning,
    // Alerts
    alerts, getUnreadAlerts, markAlertRead, markAllAlertsRead, acknowledgeAlert, dismissAlert, addAlert,
    // Rosters & Multi-shift
    rosters, rosterTemplates, publishRoster, respondToRoster, refreshRosters, saveRosterTemplate,
    deleteRosterTemplate, getWeekRosters, getGuardRoster, getGuardRosters, getGuardTodayShifts, getTodayRoster,
    // Checkpoints
    saveCheckpoints,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

// ─── Utility functions ────────────────────────────────────────────────────────
export function getDistanceFromLatLonInMeters(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const R = 6371e3; // metres
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c);
}

function todayDateStr() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function todayKey() {
  return getUKDayKey();
}

function isThisWeek(weekStartDate) {
  return isCurrentUKWeek(weekStartDate);
}

function getMinutesFromTime(date, timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const scheduled = new Date(date);
  scheduled.setHours(h, m, 0, 0);
  return Math.round((date - scheduled) / 60000);
}

export function formatTime(date) {
  return new Date(date).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function formatDate(date) {
  return new Date(date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}
