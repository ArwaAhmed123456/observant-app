import React, { useRef, useState, useMemo, useEffect } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, Alert,
  Modal, TextInput, KeyboardAvoidingView, Platform, Image,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp, formatTime } from '../../context/AppContext';
import { registerPushNotifications } from '../../services/pushNotifications';
import { LogOut, Bell, MapPin, CheckCircle, AlertTriangle, Clock, Users, Zap, ClipboardList, Shield, PlusCircle, ChevronRight, X, Trash2, Camera } from 'lucide-react-native';
import { AppHeader } from '../components/AppHeader';
import { StatusTile } from '../components/StatusTile';
import { EmptyState } from '../components/EmptyState';
import { P, SP, BR, FONT, SH_TOKENS } from '../../ds';
import { COLORS, S, R, TYPE, shadows, cardStyle } from '../../theme';
import * as Location from 'expo-location';
import { isValidWhat3Words, normalizeWhat3Words, getCoordinatesFromWhat3Words, getWhat3WordsSync } from '../../utils/what3words';
import { authorizedImageSource } from '../../services/api';

const TABS = ['overview', 'alerts'];

export function ManagerDashboardScreen({ navigation }) {
  const insets = useSafeAreaInsets();
  const safeBottom = Math.max(insets.bottom, 16);
  const {
    currentUser, users, sites, logout, createUser, updateUser, deleteUser, createSite,
    shiftSessions, checkCalls, patrolSessions,
    alerts, markAlertRead, markAllAlertsRead, acknowledgeAlert, getUnreadAlerts,
    addAlert, addManualCheckCall, addManualPatrol,
  } = useApp();

  const [tab, setTab] = useState('overview');

  useEffect(() => {
    registerPushNotifications().catch(() => {});
  }, []);

  // Alert detail modal
  const [selectedAlert, setSelectedAlert] = useState(null);
  const [fullEvidencePhoto, setFullEvidencePhoto] = useState(null);

  // Worker deletion state with validation
  const [deleteWorkerTarget, setDeleteWorkerTarget] = useState(null);
  const [deleteWorkerInput, setDeleteWorkerInput] = useState('');
  const [deleteWorkerLoading, setDeleteWorkerLoading] = useState(false);

  // Manual log modal
  const [manualGuard, setManualGuard]   = useState(null);
  const [manualType, setManualType]     = useState('check_call'); // check_call | patrol
  const [manualResponse, setManualResponse] = useState('yes');
  const [manualNote, setManualNote]     = useState('');
  const [manualLoading, setManualLoading] = useState(false);

  // Manager-created guard account
  const [createGuardVisible, setCreateGuardVisible] = useState(false);
  const [createGuardBusy, setCreateGuardBusy] = useState(false);
  const [guardDraft, setGuardDraft] = useState({ name: '', email: '', password: '', badgeNumber: '', phone: '', assignedSiteIds: [] });

  // Manager-created site
  const [createSiteVisible, setCreateSiteVisible] = useState(false);
  const [createSiteBusy, setCreateSiteBusy] = useState(false);
  const createSiteInFlight = useRef(false);
  const [subFormParent, setSubFormParent] = useState(null); // 'guard' | 'reassign' | null
  const [siteDraft, setSiteDraft] = useState({
    name: '',
    address: '',
    what3words: '',
    geofenceRadius: '250',
  });

  // Reassign guard site
  const [reassignGuard, setReassignGuard] = useState(null);
  const [reassignSiteIds, setReassignSiteIds] = useState([]);
  const [reassignBusy, setReassignBusy] = useState(false);

  const managerSiteIds = [
    ...(currentUser?.siteIds || []),
    ...(currentUser?.managedSiteIds || []),
    ...(currentUser?.siteId ? [currentUser.siteId] : []),
  ].map(String);
  const currentUserId = String(currentUser?.id || currentUser?._id || '');
  const canSeeSite = (siteId, siteObj) => {
    if (currentUser?.role === 'admin' || currentUser?.role === 'superadmin') return true;
    const sId = String(siteId || '');
    if (managerSiteIds.includes(sId)) return true;
    if (siteObj && String(siteObj.managerId || '') === currentUserId) return true;
    const found = (sites || []).find(s => String(s.id || s._id) === sId);
    if (found && String(found.managerId || '') === currentUserId) return true;
    return false;
  };
  const availableSites = (sites || []).filter(site => site && site.active !== false && canSeeSite(site.id || site._id, site));
  const guardSiteIds = u => [...new Set([u?.siteId, ...(u?.assignedSiteIds || [])].filter(Boolean).map(String))];
  const guards   = (users || []).filter(u => u && u.role === 'guard' && u.active !== false && u.status !== 'inactive' && guardSiteIds(u).some(id => canSeeSite(id)));
  const unread   = typeof getUnreadAlerts === 'function' ? (getUnreadAlerts(currentUser?.id || currentUser?._id) || []) : [];
  const todayStr = new Date().toISOString().slice(0,10);

  const getGuardStatus = g => {
    if (!g) return { active: false, session: null };
    const gId = String(g.id || g._id || '');
    const session = (shiftSessions || []).find(s => {
      const sGuardId = String(s?.guardId?._id || s?.guardId?.id || s?.guardId || '');
      return sGuardId === gId && !s?.bookedOffAt && s?.status !== 'completed' && s?.status !== 'booked_off';
    });
    return { active: !!session, session };
  };

  const todayStats = {
    activeGuards:    guards.filter(g => getGuardStatus(g).active).length,
    totalCheckCalls: (checkCalls || []).filter(cc => cc?.firedAt?.startsWith(todayStr) && guards.some(g => String(g.id || g._id) === String(cc.guardId?._id || cc.guardId?.id || cc.guardId))).length,
    missedCheckCalls: 0,
    completedPatrols:(patrolSessions || []).filter(ps => ps?.startedAt?.startsWith(todayStr) && ps.finishedAt && guards.some(g => String(g.id || g._id) === String(ps.guardId?._id || ps.guardId?.id || ps.guardId))).length,
    sosAlerts:       0,
  };

  const sortedGuards = useMemo(() => {
    return [...guards].sort((a, b) => {
      const { active: aActive, session: aSession } = getGuardStatus(a);
      const { active: bActive, session: bSession } = getGuardStatus(b);

      // Active (on-duty) guards MUST always be displayed above inactive / booked-off guards
      if (aActive !== bActive) return aActive ? -1 : 1;

      // If both active, show most recently booked on guard first
      if (aActive && bActive) {
        const aTime = new Date(aSession?.bookedOnAt || 0).getTime();
        const bTime = new Date(bSession?.bookedOnAt || 0).getTime();
        if (bTime !== aTime) return bTime - aTime;
      }

      return (a.name || '').localeCompare(b.name || '');
    });
  }, [guards, shiftSessions]);

  const handleCreateGuard = async () => {
    const { name, email, password, badgeNumber, phone, assignedSiteIds } = guardDraft;
    if (!name.trim() || !email.trim() || !assignedSiteIds.length) {
      Alert.alert('Complete guard details', 'Enter the guard name and work email, then assign at least one site.');
      return;
    }
    if (password.length < 6) {
      Alert.alert('Password too short', 'Set a temporary password with at least 6 characters.');
      return;
    }
    setCreateGuardBusy(true);
    try {
      const result = await createUser({
        name: name.trim(), email: email.trim().toLowerCase(), password,
        role: 'guard', badgeNumber: badgeNumber.trim(), phone: phone.trim(), siteId: assignedSiteIds[0], assignedSiteIds,
      });
      if (!result?.success) throw new Error(result?.error || 'The guard account could not be created.');
      setCreateGuardVisible(false);
      setGuardDraft({ name: '', email: '', password: '', badgeNumber: '', phone: '', assignedSiteIds: [] });
      Alert.alert('Guard account created', `${result.user?.name || name} is assigned to ${assignedSiteIds.length} site${assignedSiteIds.length === 1 ? '' : 's'}. Assign their shifts next.`, [
        { text: 'Assign schedule', onPress: () => navigation?.navigate('Schedule') },
        { text: 'Done' },
      ]);
    } catch (error) {
      Alert.alert('Could not create guard', error.message || 'Check the details and try again.');
    } finally {
      setCreateGuardBusy(false);
    }
  };

  const handleCreateSite = async () => {
    if (createSiteInFlight.current) return;
    const { name, address, geofenceRadius, what3words } = siteDraft;
    if (!name.trim()) {
      Alert.alert('Site Name Required', 'Please enter a name for the new site.');
      return;
    }

    const trimmedW3W = (what3words || '').trim();
    if (trimmedW3W && !isValidWhat3Words(trimmedW3W)) {
      Alert.alert('Invalid What3Words', 'Please enter a valid format such as word.word.word or ///word.word.word.');
      return;
    }

    createSiteInFlight.current = true;
    setCreateSiteBusy(true);
    try {
      let coords = null;
      if (trimmedW3W) {
        try {
          coords = await getCoordinatesFromWhat3Words(trimmedW3W);
        } catch {
          // If offline or API fails, fallback to local coordinates if available
        }
      }

      let finalW3w = trimmedW3W ? normalizeWhat3Words(trimmedW3W) : null;
      let finalLat = coords?.latitude ?? siteDraft.latitude;
      let finalLng = coords?.longitude ?? siteDraft.longitude;

      const result = await createSite({
        name: name.trim(),
        address: address.trim(),
        what3words: finalW3w,
        latitude: finalLat ?? undefined,
        longitude: finalLng ?? undefined,
        managerId: currentUser?.id || currentUser?._id,
        geofenceRadiusMetres: Math.max(50, Number(geofenceRadius) || 250),
      });

      if (!result?.success) throw new Error(result?.error || 'Site creation failed.');

      const newId = String(result.site?.id || result.site?._id || '');
      const parent = subFormParent;
      if (newId) {
        if (parent === 'guard') setGuardDraft(prev => ({ ...prev, assignedSiteIds: [...new Set([...prev.assignedSiteIds, newId])] }));
        if (parent === 'reassign') setReassignSiteIds(previous => [...new Set([...previous, newId])]);
      }

      setCreateSiteVisible(false);
      setSiteDraft({ name: '', address: '', what3words: '', latitude: null, longitude: null, geofenceRadius: '250' });

      // If opened from a parent sub-form, restore it with the newly created site selected
      setSubFormParent(null);
      if (parent === 'guard') {
        setCreateGuardVisible(true);
      } else if (parent === 'reassign') {
        // reassignGuard remains set
      }

      const w3wNote = result.what3wordsLookupUnavailable
        ? '\n\nThe What3Words lookup could not complete. Check the API key/network or add the address manually in site details.'
        : '';
      Alert.alert(result.alreadyRegistered ? 'Site Already Registered' : 'Site Created', `${result.site?.name || name} is available and selected.${w3wNote}`);
    } catch (error) {
      Alert.alert('Could not create site', error.message || 'Please try again.');
    } finally {
      createSiteInFlight.current = false;
      setCreateSiteBusy(false);
    }
  };

  const handleReassignSite = async () => {
    if (!reassignGuard || !reassignSiteIds.length) return;
    setReassignBusy(true);
    try {
      const res = await updateUser(reassignGuard.id || reassignGuard._id, { siteId: reassignSiteIds[0], assignedSiteIds: reassignSiteIds });
      if (!res?.success) throw new Error(res?.error || 'Failed to update site assignment.');
      Alert.alert('Sites Assigned', `${reassignGuard.name} has been assigned to ${reassignSiteIds.length} site${reassignSiteIds.length === 1 ? '' : 's'}.`);
      setReassignGuard(null);
    } catch (err) {
      Alert.alert('Could not update site', err.message || 'Please try again.');
    } finally {
      setReassignBusy(false);
    }
  };

  // ── Manual Log ─────────────────────────────────────────────────────────────
  const handleSubmitManualLog = async () => {
    if (!manualGuard) return;
    setManualLoading(true);
    if (manualType === 'check_call') {
      await addManualCheckCall({
        guardId: manualGuard.id || manualGuard._id,
        siteId: manualGuard.siteId,
        response: manualResponse,
        note: manualNote,
      });
    } else {
      await addManualPatrol({
        guardId: manualGuard.id || manualGuard._id,
        siteId: manualGuard.siteId,
        note: manualNote,
      });
    }
    setManualLoading(false);
    setManualGuard(null);
    setManualNote('');
    Alert.alert(
      'Manual Log Recorded',
      `${manualType === 'check_call' ? 'Check call' : 'Patrol'} manually logged on behalf of ${manualGuard.name}.\n\nThis is clearly flagged as "Manually logged by Manager" in Reports.`
    );
  };

  // ── Alert severity ─────────────────────────────────────────────────────────
  const alertSeverity = (type) => {
    if (type === 'sos') {
      return { color: '#ff2d55', bg: 'rgba(255,45,85,0.18)', border: '#ff2d55', icon: '🚨', label: 'URGENT SOS', isUrgent: true };
    }
    if (type === 'guard_not_arrived') {
      return { color: '#ef4444', bg: 'rgba(239,68,68,0.14)', border: '#ef4444', icon: '🚨', label: 'NOT BOOKED ON', isUrgent: true };
    }
    if (type === 'check_call_missed') {
      return { color: '#ef4444', bg: 'rgba(239,68,68,0.14)', border: '#ef4444', icon: '📞', label: 'MISSED CHECK CALL', isUrgent: true };
    }
    if (type === 'guard_not_signed_out') {
      return { color: '#ea580c', bg: 'rgba(234,88,12,0.14)', border: '#ea580c', icon: '⏰', label: 'NOT SIGNED OUT' };
    }
    if (type === 'guard_booked_late') {
      return { color: '#f59e0b', bg: 'rgba(245,158,11,0.12)', border: '#d97706', icon: '⚠', label: 'LATE ARRIVAL' };
    }
    if (type === 'guard_signed_out') {
      return { color: '#16a34a', bg: 'rgba(22,163,74,0.12)', border: '#16a34a', icon: '✓', label: 'SIGNED OUT' };
    }
    if (type === 'random_prompt_ignored') {
      return { color: '#16a34a', bg: 'rgba(22,163,74,0.12)', border: '#16a34a', icon: '✓', label: 'SURPRISE PATROL VERIFIED' };
    }
    if (type === 'check_call_issue') {
      return { color: '#f59e0b', bg: 'rgba(245,158,11,0.12)', border: '#d97706', icon: '⚠',  label: 'ISSUE REPORTED' };
    }
    if (type === 'geofence_warning') {
      return { color: '#ea580c', bg: 'rgba(234,88,12,0.14)', border: '#ea580c', icon: '📍', label: 'OUT OF BOUNDS' };
    }
    if (type === 'patrol_incomplete') {
      return { color: '#f59e0b', bg: 'rgba(245,158,11,0.12)', border: '#d97706', icon: '⚠', label: 'PATROL INCOMPLETE' };
    }
    return { color: COLORS.info, bg: COLORS.infoBg, border: COLORS.info, icon: 'ℹ', label: 'OPERATIONAL INFO' };
  };

  const mgrAlerts = [...(alerts || [])]
    .filter(a => {
      if (['random_prompt_ignored', 'geofence_warning'].includes(a.type)) return false;
      const role = currentUser?.role;
      if (role === 'admin' || role === 'superadmin') return true;
      const userSiteIds = new Set([
        ...(currentUser?.siteIds || []),
        ...(currentUser?.managedSiteIds || []),
      ].map(String));
      return userSiteIds.has(String(a.siteId || ''));
    })
    .sort((a, b) => {
      // SOS and critical alerts always first
      if (['sos', 'guard_not_arrived', 'check_call_missed'].includes(a.type) && !['sos', 'guard_not_arrived', 'check_call_missed'].includes(b.type)) return -1;
      if (['sos', 'guard_not_arrived', 'check_call_missed'].includes(b.type) && !['sos', 'guard_not_arrived', 'check_call_missed'].includes(a.type)) return 1;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

  const priorityAlerts = mgrAlerts.filter(alert =>
    ['sos', 'guard_not_arrived', 'check_call_missed', 'guard_not_signed_out', 'guard_booked_late', 'check_call_issue', 'patrol_missing_checkpoints'].includes(alert.type)
      && !alert.read
  ).slice(0, 3);

  return (
    <View style={styles.root}>
      <AppHeader right={
        <>
          {todayStats.sosAlerts > 0 && (
            <View style={styles.sosBadge}>
              <Zap color={COLORS.white} size={14} />
              <Text style={styles.sosBadgeTxt}>SOS</Text>
            </View>
          )}

          <TouchableOpacity style={styles.alertIconBtn} onPress={() => setTab('alerts')}>
            <Bell color={unread.length > 0 ? COLORS.missed : COLORS.textMuted} size={22} />
            {unread.length > 0 && (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{unread.length > 9 ? '9+' : unread.length}</Text>
              </View>
            )}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => Alert.alert('Sign Out', 'Are you sure?', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Sign Out', style: 'destructive', onPress: logout },
          ])}>
            <LogOut color={COLORS.textMuted} size={20} />
          </TouchableOpacity>
        </>
      } />

      {/* Tabs */}
      <View style={styles.tabs}>
        {TABS.map(t => (
          <TouchableOpacity key={t} style={[styles.tab, tab === t && styles.tabActive]} onPress={() => setTab(t)}>
            <Text style={[styles.tabTxt, tab === t && styles.tabTxtActive]}>
              {t === 'overview' ? 'Overview' : `Alerts${unread.length > 0 ? ` (${unread.length})` : ''}`}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {tab === 'overview' ? (
        <ScrollView showsVerticalScrollIndicator={false} style={styles.scroll}>
          <Text style={styles.greeting}>
            {new Date().getHours() < 12 ? 'Good morning' : new Date().getHours() < 18 ? 'Good afternoon' : 'Good evening'}, {currentUser?.name?.split(' ')[0]}
          </Text>

          {/* SOS alert banner if any */}
          {todayStats.sosAlerts > 0 && (
            <TouchableOpacity style={styles.sosBanner} onPress={() => setTab('alerts')}>
              <Zap color={COLORS.white} size={18} fill={COLORS.white} />
              <Text style={styles.sosBannerTxt}>{todayStats.sosAlerts} active SOS alert{todayStats.sosAlerts > 1 ? 's' : ''} — tap to view</Text>
            </TouchableOpacity>
          )}

          {priorityAlerts.length > 0 && (
            <View style={styles.priorityAlerts}>
              <View style={styles.priorityHeader}>
                <AlertTriangle color={P.danger} size={16} />
                <Text style={styles.priorityTitle}>Alert Center</Text>
                <Text style={styles.priorityCount}>{priorityAlerts.length} active</Text>
              </View>
              {priorityAlerts.map(alert => {
                const critical = alert.type === 'sos';
                const accent = critical ? P.danger : alert.type === 'check_call_missed' || alert.type === 'check_call_issue' ? P.warn : P.info;
                return (
                  <TouchableOpacity
                    key={alert.id || alert._id}
                    style={[styles.priorityCard, { borderLeftColor: accent, backgroundColor: critical ? P.dangerSubtle : P.warnSubtle }]}
                    onPress={() => setTab('alerts')}
                    activeOpacity={0.82}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.priorityCardTitle, { color: accent }]} numberOfLines={1}>{alert.title || 'Security alert'}</Text>
                      <Text style={styles.priorityCardDetail} numberOfLines={2}>{alert.message || 'Review this operational alert.'}</Text>
                    </View>
                    <Text style={styles.priorityCardTime}>{formatTime(alert.createdAt)}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          )}

          {/* KPI row */}
          <View style={styles.kpiRow}>
            <KPICard value={todayStats.activeGuards}    label="On Duty"   />
            <KPICard value={todayStats.totalCheckCalls} label="Calls"     />
            <KPICard value={0} label="Missed" color={COLORS.ok || '#16A34A'} />
            <KPICard value={todayStats.completedPatrols} label="Patrols"  />
          </View>

          <View style={styles.guardSectionHeader}>
            <Text style={[styles.sectionTitle, { flex: 1, marginBottom: 0 }]}>LIVE GUARD STATUS ({guards.length})</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TouchableOpacity style={styles.addSiteButton} onPress={() => setCreateSiteVisible(true)}>
                <Text style={styles.addSiteButtonText}>+ Add site</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.addGuardButton} onPress={() => {
                if (!availableSites.length) {
                  Alert.alert('No site assigned', 'Register or assign a site before creating guards.', [
                    { text: 'Register site now', onPress: () => setCreateSiteVisible(true) },
                    { text: 'Cancel', style: 'cancel' }
                  ]);
                  return;
                }
                setGuardDraft(previous => ({ ...previous, assignedSiteIds: previous.assignedSiteIds.length ? previous.assignedSiteIds : [String(availableSites[0].id || availableSites[0]._id)] }));
                setCreateGuardVisible(true);
              }}>
                <Text style={styles.addGuardButtonText}>+ Add guard</Text>
              </TouchableOpacity>
            </View>
          </View>
          {sortedGuards.length === 0 ? (
            <EmptyState
              icon="shield"
              title="No Officers Deployed"
              message="There are currently no security officers assigned to your operational sites."
              style={{ marginVertical: SP.px24 }}
            />
          ) : (
            sortedGuards.map(guard => {
              const { active, session } = getGuardStatus(guard);
              const site         = sites.find(s => s.id === guard.siteId || s._id === guard.siteId);
              const todayCC      = (checkCalls || []).filter(cc => (cc.guardId === guard.id || cc.guardId === guard._id) && cc.firedAt?.startsWith(todayStr));
              const todayPatrols = (patrolSessions || []).filter(ps => (ps.guardId === guard.id || ps.guardId === guard._id) && ps.startedAt?.startsWith(todayStr));
              const latestCheckCall = (checkCalls || []).filter(cc => cc.guardId === (guard.id || guard._id)).sort((a, b) => new Date(b.respondedAt || b.firedAt) - new Date(a.respondedAt || a.firedAt))[0];
              const latestPatrol = (patrolSessions || []).filter(ps => ps.guardId === (guard.id || guard._id)).sort((a, b) => new Date(b.finishedAt || b.startedAt) - new Date(a.finishedAt || a.startedAt))[0];

              return (
                <StatusTile
                  key={guard.id || guard._id}
                  guard={guard}
                  active={active}
                  session={session}
                  site={site}
                  todayCheckCalls={todayCC}
                  todayPatrols={todayPatrols}
                  latestCheckCall={latestCheckCall}
                  latestPatrol={latestPatrol}
                  onPress={() => navigation?.navigate('GuardCheckCallPath', { guardId: guard.id || guard._id })}
                  onManualLog={(g) => setManualGuard(g)}
                  onReassignSite={(g) => {
                    setReassignGuard(g);
                    setReassignSiteIds(guardSiteIds(g));
                  }}
                  onDeleteGuard={(g) => {
                    setDeleteWorkerTarget(g);
                    setDeleteWorkerInput('');
                  }}
                />
              );
            })
          )}
        </ScrollView>
      ) : (
        <ScrollView showsVerticalScrollIndicator={false} style={styles.scroll}>
          <View style={styles.alertsHeader}>
            <Text style={styles.sectionTitle}>SECURITY ALERTS & EXCEPTIONS</Text>
            {unread.length > 0 && (
              <TouchableOpacity onPress={markAllAlertsRead}>
                <Text style={styles.markAll}>Mark all read</Text>
              </TouchableOpacity>
            )}
          </View>

          {mgrAlerts.length === 0 ? (
            <EmptyState
              icon="alert"
              title="Zero Security Exceptions"
              message="All monitored security sites are operating within normal parameters. No active alerts."
              style={{ marginTop: SP.px32 }}
            />
          ) : null}

          {mgrAlerts.map(alert => {
            const sev = alertSeverity(alert.type);
            const isUnread = !alert.read && !(alert.readBy || []).includes(currentUser?.id || currentUser?._id);
            return (
              <TouchableOpacity
                key={alert.id || alert._id}
                style={[styles.alertCard, { borderColor: sev.border, backgroundColor: sev.bg }]}
                onPress={() => {
                  markAlertRead(alert.id || alert._id);
                  setSelectedAlert(alert);
                }}
                activeOpacity={0.8}
              >
                <View style={[styles.alertSevBadge, { backgroundColor: sev.color }]}>
                  <Text style={styles.alertSevTxt}>{sev.label}</Text>
                </View>
                <View style={{ flex: 1, paddingLeft: S.sm }}>
                  <Text style={[styles.alertMsg, { color: sev.color }]}>{alert.title || alert.message}</Text>
                  {alert.message && alert.title && <Text style={styles.alertDetail} numberOfLines={2}>{alert.message}</Text>}
                  {alert.note && <Text style={styles.alertNote}>"{alert.note}"</Text>}
                  <Text style={styles.alertTime}>{formatTime(alert.createdAt)}</Text>
                </View>
                {isUnread && <View style={[styles.unreadDot, { backgroundColor: sev.color }]} />}
                <ChevronRight size={16} color={sev.color} style={{ alignSelf: 'center', marginLeft: 4 }} />
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}

      {/* ── Alert Detail Modal ── */}
      <Modal visible={!!selectedAlert} transparent animationType="fade" onRequestClose={() => setSelectedAlert(null)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.alertDetailCard, { paddingBottom: safeBottom + S.xl }]}>
            {selectedAlert && (() => {
              const sev = alertSeverity(selectedAlert.type);
              const targetGuard = (users || []).find(u => u.id === selectedAlert.guardId || u._id === selectedAlert.guardId);
              const targetSite = (sites || []).find(s => s.id === selectedAlert.siteId || s._id === selectedAlert.siteId);
              const guardName = selectedAlert.guardName || targetGuard?.name || 'Officer';
              const badgeNum = selectedAlert.badgeNumber || targetGuard?.badgeNumber || '—';
              const siteName = selectedAlert.siteName || targetSite?.name || 'Assigned Site';

              return (
                <ScrollView contentContainerStyle={{ paddingBottom: 16 }} showsVerticalScrollIndicator={false}>
                  <View style={styles.alertDetailHeader}>
                    <View style={[styles.alertSevBadge, { backgroundColor: sev.color }]}>
                      <Text style={styles.alertSevTxt}>{sev.label}</Text>
                    </View>
                    <TouchableOpacity onPress={() => setSelectedAlert(null)} style={{ padding: 4 }}>
                      <X size={20} color={P.t3} />
                    </TouchableOpacity>
                  </View>

                  <Text style={[styles.alertDetailTitle, { color: sev.color }]}>
                    {selectedAlert.title || 'Security Exception Alert'}
                  </Text>
                  <Text style={styles.alertDetailTime}>{formatTime(selectedAlert.createdAt)} · {new Date(selectedAlert.createdAt).toLocaleDateString()}</Text>

                  {/* Officer & Site Telemetry Card */}
                  <View style={styles.telemetryCard}>
                    <View style={styles.telemetryRow}>
                      <Text style={styles.telemetryLabel}>SECURITY OFFICER:</Text>
                      <Text style={styles.telemetryVal}>{guardName} ({badgeNum})</Text>
                    </View>
                    <View style={styles.telemetryRow}>
                      <Text style={styles.telemetryLabel}>OPERATIONAL SITE:</Text>
                      <Text style={styles.telemetryVal}>{siteName}</Text>
                    </View>
                    {selectedAlert.category && (
                      <View style={styles.telemetryRow}>
                        <Text style={styles.telemetryLabel}>ISSUE CATEGORY:</Text>
                        <Text style={[styles.telemetryVal, { color: P.warn }]}>{selectedAlert.category}</Text>
                      </View>
                    )}
                  </View>

                  {/* Message description */}
                  <View style={styles.alertMessageBox}>
                    <Text style={styles.alertMessageTxt}>{selectedAlert.message}</Text>
                  </View>

                  {selectedAlert.note && (
                    <View style={styles.alertNoteBox}>
                      <Text style={styles.alertNoteLabel}>OFFICER NOTE / EXPLANATION:</Text>
                      <Text style={styles.alertNoteContent}>"{selectedAlert.note}"</Text>
                    </View>
                  )}

                  {/* Attached Photo Evidence */}
                  {Boolean(selectedAlert.photoUrl || selectedAlert.photoUri) && (
                    <View style={styles.alertPhotoSection}>
                      <View style={styles.alertPhotoHeader}>
                        <Camera size={14} color={P.blueLight} />
                        <Text style={styles.alertPhotoTitle}>ATTACHED PHOTO EVIDENCE</Text>
                      </View>
                      <TouchableOpacity
                        activeOpacity={0.9}
                        onPress={() => setFullEvidencePhoto(selectedAlert.photoUrl || selectedAlert.photoUri)}
                        style={styles.alertPhotoWrap}
                      >
                        <Image
                          source={authorizedImageSource(selectedAlert.photoUrl || selectedAlert.photoUri)}
                          style={styles.alertPhotoImg}
                          resizeMode="cover"
                        />
                        <View style={styles.alertPhotoZoomBadge}>
                          <Text style={styles.alertPhotoZoomTxt}>🔍 Tap to view full size</Text>
                        </View>
                      </TouchableOpacity>
                    </View>
                  )}

                  {/* Action Buttons */}
                  <View style={{ gap: 10, marginTop: 16 }}>
                    {selectedAlert.type === 'guard_not_arrived' && (
                      selectedAlert.acknowledgedAt ? (
                        <View style={styles.alertNoteBox}>
                          <Text style={styles.alertNoteLabel}>MANAGER RESPONSE RECORDED</Text>
                          <Text style={styles.alertNoteContent}>"{selectedAlert.acknowledgedNote || 'Okay, noted'}"</Text>
                        </View>
                      ) : (
                        <TouchableOpacity
                          style={[styles.actionPrimaryBtn, { backgroundColor: COLORS.ok }]}
                          onPress={async () => {
                            try {
                              await acknowledgeAlert(selectedAlert.id || selectedAlert._id, 'Okay, noted');
                              setSelectedAlert(null);
                            } catch (err) {
                              Alert.alert('Could not record response', err.message || 'Please try again.');
                            }
                          }}
                        >
                          <Text style={styles.actionPrimaryTxt}>✓ Okay, Noted (Stop Repeat Alerts)</Text>
                        </TouchableOpacity>
                      )
                    )}

                    {selectedAlert.guardId && (
                      <TouchableOpacity
                        style={styles.actionPrimaryBtn}
                        onPress={() => {
                          const gId = selectedAlert.guardId;
                          setSelectedAlert(null);
                          navigation?.navigate('GuardCheckCallPath', { guardId: gId });
                        }}
                      >
                        <Text style={styles.actionPrimaryTxt}>View Guard Check-Call Path →</Text>
                      </TouchableOpacity>
                    )}

                    {targetGuard && (
                      <TouchableOpacity
                        style={styles.actionSecondaryBtn}
                        onPress={() => {
                          setManualGuard(targetGuard);
                          setSelectedAlert(null);
                        }}
                      >
                        <Text style={styles.actionSecondaryTxt}>Log Manual Check Call on Behalf</Text>
                      </TouchableOpacity>
                    )}

                    <TouchableOpacity style={styles.cancelBtn} onPress={() => setSelectedAlert(null)}>
                      <Text style={styles.cancelBtnTxt}>Dismiss & Close</Text>
                    </TouchableOpacity>
                  </View>
                </ScrollView>
              );
            })()}
          </View>
        </View>
      </Modal>

      {/* Create Site Modal */}
      <Modal visible={createSiteVisible} transparent animationType="slide" onRequestClose={() => setCreateSiteVisible(false)}>
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={0}
        >
          <ScrollView
            style={styles.createGuardSheet}
            contentContainerStyle={{ paddingBottom: safeBottom + 40 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text style={styles.modalTitle}>Register New Security Site</Text>
            <Text style={styles.modalSub}>Add a new site or client facility to your management portfolio. You can assign security officers and check-calls immediately.</Text>

            <Text style={styles.fieldLabel}>Site Name *</Text>
            <TextInput
              style={styles.accountInput}
              value={siteDraft.name}
              onChangeText={name => setSiteDraft(v => ({ ...v, name }))}
              placeholder="e.g. Metro Data Center, North Gate"
              placeholderTextColor={COLORS.textDisabled}
            />

            <Text style={styles.fieldLabel}>Site Address / Location</Text>
            <TextInput
              style={styles.accountInput}
              value={siteDraft.address}
              onChangeText={address => setSiteDraft(v => ({ ...v, address }))}
              placeholder="e.g. 100 Commercial Road, London"
              placeholderTextColor={COLORS.textDisabled}
            />

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
              <Text style={styles.fieldLabel}>What3Words Location (///word.word.word)</Text>
              <TouchableOpacity
                onPress={async () => {
                  try {
                    const perm = await Location.requestForegroundPermissionsAsync();
                    if (perm.status === 'granted') {
                      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
                      const lat = pos.coords.latitude;
                      const lon = pos.coords.longitude;
                      const w3w = getWhat3WordsSync(lat, lon);
                      setSiteDraft(v => ({
                        ...v,
                        what3words: w3w || '',
                        latitude: lat,
                        longitude: lon,
                      }));
                      Alert.alert(
                        'GPS Location Recorded',
                        `Coordinates saved: ${lat.toFixed(4)}°, ${lon.toFixed(4)}°.\n\nThe app will request an official What3Words address when you save the site. If lookup is unavailable, you can enter the address manually.`
                      );
                    } else {
                      Alert.alert('Location Permission', 'Permission needed to capture current GPS coordinates.');
                    }
                  } catch (err) {
                    Alert.alert('Location Error', err.message);
                  }
                }}
              >
                <Text style={{ color: COLORS.brand, fontSize: 11, fontWeight: '700' }}>📍 Auto-detect GPS</Text>
              </TouchableOpacity>
            </View>
            <TextInput
              style={styles.accountInput}
              value={siteDraft.what3words}
              onChangeText={what3words => setSiteDraft(v => ({ ...v, what3words }))}
              placeholder="e.g. ///filled.count.soap"
              placeholderTextColor={COLORS.textDisabled}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <Text style={styles.fieldLabel}>Geofence Perimeter Radius (Metres)</Text>
            <TextInput
              style={styles.accountInput}
              value={siteDraft.geofenceRadius}
              onChangeText={geofenceRadius => setSiteDraft(v => ({ ...v, geofenceRadius }))}
              placeholder="250"
              placeholderTextColor={COLORS.textDisabled}
              keyboardType="numeric"
            />

            <TouchableOpacity style={[styles.submitBtn, createSiteBusy && styles.btnDisabled]} onPress={handleCreateSite} disabled={createSiteBusy}>
              <Text style={styles.submitBtnTxt}>{createSiteBusy ? 'Registering Site…' : 'Register & Enable Site'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.cancelBtn}
              onPress={() => {
                setCreateSiteVisible(false);
                const parent = subFormParent;
                setSubFormParent(null);
                if (parent === 'guard') setCreateGuardVisible(true);
              }}
            >
              <Text style={styles.cancelBtnTxt}>Cancel</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Create Guard Modal */}
      <Modal visible={createGuardVisible} transparent animationType="slide" onRequestClose={() => setCreateGuardVisible(false)}>
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={0}
        >
          <ScrollView
            style={styles.createGuardSheet}
            contentContainerStyle={{ paddingBottom: safeBottom + 40 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text style={styles.modalTitle}>Create guard account</Text>
            <Text style={styles.modalSub}>Create a sign-in for an officer at one of your assigned sites. You can publish their rota immediately after.</Text>
            <Text style={styles.fieldLabel}>Full name</Text>
            <TextInput style={styles.accountInput} value={guardDraft.name} onChangeText={name => setGuardDraft(value => ({ ...value, name }))} placeholder="Guard name" placeholderTextColor={COLORS.textDisabled} autoCapitalize="words" />
            <Text style={styles.fieldLabel}>Work email</Text>
            <TextInput style={styles.accountInput} value={guardDraft.email} onChangeText={email => setGuardDraft(value => ({ ...value, email }))} placeholder="guard@company.com" placeholderTextColor={COLORS.textDisabled} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} />
            <Text style={styles.fieldLabel}>Temporary password (6+ characters)</Text>
            <TextInput style={styles.accountInput} value={guardDraft.password} onChangeText={password => setGuardDraft(value => ({ ...value, password }))} placeholder="Set a secure temporary password" placeholderTextColor={COLORS.textDisabled} secureTextEntry autoCapitalize="none" />
            <View style={styles.guardFieldsRow}>
              <View style={{ flex: 1 }}><Text style={styles.fieldLabel}>SIA Badge</Text><TextInput style={styles.accountInput} value={guardDraft.badgeNumber} onChangeText={badgeNumber => setGuardDraft(value => ({ ...value, badgeNumber }))} placeholder="e.g. SIA-1092" placeholderTextColor={COLORS.textDisabled} /></View>
              <View style={{ flex: 1 }}><Text style={styles.fieldLabel}>Phone</Text><TextInput style={styles.accountInput} value={guardDraft.phone} onChangeText={phone => setGuardDraft(value => ({ ...value, phone }))} placeholder="Optional" placeholderTextColor={COLORS.textDisabled} keyboardType="phone-pad" /></View>
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
              <Text style={styles.fieldLabel}>Assign site</Text>
              <TouchableOpacity onPress={() => {
                setSubFormParent('guard');
                setCreateGuardVisible(false);
                setCreateSiteVisible(true);
              }}>
                <Text style={{ color: COLORS.brand, fontSize: 11, fontWeight: '700' }}>+ Add new site</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.typeRow}>
              {availableSites.map(site => {
                const id = String(site.id || site._id);
                const active = guardDraft.assignedSiteIds.includes(id);
                return <TouchableOpacity key={id} style={[styles.typePill, active && styles.typePillActive]} onPress={() => setGuardDraft(value => ({ ...value, assignedSiteIds: active ? value.assignedSiteIds.filter(siteId => siteId !== id) : [...value.assignedSiteIds, id] }))}><Text style={[styles.typePillTxt, active && styles.typePillTxtActive]}>{active ? '✓ ' : ''}{site.name}</Text></TouchableOpacity>;
              })}
            </View>
            <TouchableOpacity style={[styles.submitBtn, createGuardBusy && styles.btnDisabled]} onPress={handleCreateGuard} disabled={createGuardBusy}>
              <Text style={styles.submitBtnTxt}>{createGuardBusy ? 'Creating account…' : 'Create guard & assign site'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.cancelBtn} onPress={() => setCreateGuardVisible(false)}><Text style={styles.cancelBtnTxt}>Cancel</Text></TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Reassign Guard Site Modal */}
      <Modal visible={!!reassignGuard} transparent animationType="slide" onRequestClose={() => setReassignGuard(null)}>
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={0}
        >
          <ScrollView
            style={styles.createGuardSheet}
            contentContainerStyle={{ paddingBottom: safeBottom + 40 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text style={styles.modalTitle}>Assign Site to Officer</Text>
            <Text style={styles.modalSub}>
              Assign or transfer <Text style={{ color: COLORS.textPrimary, fontWeight: '700' }}>{reassignGuard?.name}</Text> (SIA: {reassignGuard?.badgeNumber || 'Officer'}) to one of your active security sites.
            </Text>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
              <Text style={styles.fieldLabel}>Select Site</Text>
              <TouchableOpacity onPress={() => {
                setSubFormParent('reassign');
                setCreateSiteVisible(true);
              }}>
                <Text style={{ color: COLORS.brand, fontSize: 11, fontWeight: '700' }}>+ Register new site</Text>
              </TouchableOpacity>
            </View>

            <View style={styles.typeRow}>
              {availableSites.map(site => {
                const id = String(site.id || site._id);
                const active = reassignSiteIds.includes(id);
                return (
                  <TouchableOpacity
                    key={id}
                    style={[styles.typePill, active && styles.typePillActive]}
                    onPress={() => setReassignSiteIds(previous => active ? previous.filter(siteId => siteId !== id) : [...previous, id])}
                  >
                    <Text style={[styles.typePillTxt, active && styles.typePillTxtActive]}>{site.name}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <TouchableOpacity
              style={[styles.submitBtn, (!reassignSiteIds.length || reassignBusy) && styles.btnDisabled]}
              onPress={handleReassignSite}
              disabled={!reassignSiteIds.length || reassignBusy}
            >
              <Text style={styles.submitBtnTxt}>{reassignBusy ? 'Updating Assignment…' : 'Confirm Site Assignment'}</Text>
            </TouchableOpacity>

            <TouchableOpacity style={styles.cancelBtn} onPress={() => setReassignGuard(null)}>
              <Text style={styles.cancelBtnTxt}>Cancel</Text>
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={!!manualGuard} transparent animationType="slide" onRequestClose={() => { setManualGuard(null); setManualNote(''); }}>
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'} keyboardVerticalOffset={0}>
          <ScrollView
            contentContainerStyle={styles.keyboardFormContent}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            showsVerticalScrollIndicator={false}
          >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Manual Log</Text>
            <Text style={styles.modalSub}>
              Logging on behalf of: <Text style={{ color: COLORS.textPrimary, fontWeight: '700' }}>{manualGuard?.name}</Text>
              {'\n'}This will be flagged as "Manually logged by Manager" in all reports.
            </Text>

            <Text style={styles.fieldLabel}>Log Type</Text>
            <View style={styles.typeRow}>
              {['check_call','patrol'].map(t => (
                <TouchableOpacity key={t} style={[styles.typePill, manualType === t && styles.typePillActive]} onPress={() => setManualType(t)}>
                  <Text style={[styles.typePillTxt, manualType === t && styles.typePillTxtActive]}>
                    {t === 'check_call' ? 'Check Call' : 'Patrol'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            {manualType === 'check_call' && (
              <>
                <Text style={styles.fieldLabel}>Response</Text>
                <View style={styles.typeRow}>
                  {['yes','no','missed'].map(r => (
                    <TouchableOpacity key={r} style={[styles.typePill, manualResponse === r && styles.typePillActive]} onPress={() => setManualResponse(r)}>
                      <Text style={[styles.typePillTxt, manualResponse === r && styles.typePillTxtActive]}>
                        {r === 'yes' ? '✓ Okay' : r === 'no' ? '⚠ Issue' : '✗ Missed'}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </>
            )}

            <Text style={styles.fieldLabel}>Note (optional)</Text>
            <TextInput
              style={styles.noteInput}
              value={manualNote} onChangeText={setManualNote}
              placeholder="Reason or context for manual log…"
              placeholderTextColor={COLORS.textDisabled}
              multiline numberOfLines={2} textAlignVertical="top"
            />

            <TouchableOpacity
              style={[styles.submitBtn, manualLoading && styles.btnDisabled]}
              onPress={handleSubmitManualLog} disabled={manualLoading}
            >
              <Text style={styles.submitBtnTxt}>{manualLoading ? 'Saving…' : 'Save Manual Log'}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.cancelBtn} onPress={() => { setManualGuard(null); setManualNote(''); }}>
              <Text style={styles.cancelBtnTxt}>Cancel</Text>
            </TouchableOpacity>
          </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Delete Worker Confirmation Modal with Exact Name Typing Validation */}
      <Modal visible={!!deleteWorkerTarget} transparent animationType="fade" onRequestClose={() => setDeleteWorkerTarget(null)}>
        <KeyboardAvoidingView
          style={[styles.modalOverlay, { paddingHorizontal: S.md }]}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={0}
        >
          <ScrollView
            contentContainerStyle={styles.keyboardFormContent}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.deleteWorkerCard}>
              <View style={styles.deleteWorkerHeader}>
                <View style={styles.deleteWorkerIconWrap}>
                  <Trash2 size={24} color={P.danger} />
                </View>
                <TouchableOpacity onPress={() => { setDeleteWorkerTarget(null); setDeleteWorkerInput(''); }} style={{ padding: 6 }}>
                  <X size={20} color={P.t3} />
                </TouchableOpacity>
              </View>

              <Text style={styles.deleteWorkerTitle}>Permanently Delete Officer Account</Text>
              <Text style={styles.deleteWorkerSub}>
                This action cannot be undone. All login credentials and shift allocations for this officer will be terminated.
              </Text>

              <View style={styles.deleteWorkerSummary}>
                <Text style={styles.deleteWorkerName}>{deleteWorkerTarget?.name}</Text>
                <Text style={styles.deleteWorkerBadge}>SIA Badge: {deleteWorkerTarget?.badgeNumber || '—'}</Text>
              </View>

              <Text style={styles.deleteWorkerPrompt}>
                To confirm deletion, please type the officer's exact full name below:
              </Text>
              <Text style={styles.deleteWorkerExpectedName}>"{deleteWorkerTarget?.name}"</Text>

              <TextInput
                style={[
                  styles.accountInput,
                  {
                    borderColor: deleteWorkerInput.trim().toLowerCase() === (deleteWorkerTarget?.name || '').trim().toLowerCase() ? P.danger : COLORS.borderSubtle,
                    borderWidth: 1.5,
                    marginBottom: 16,
                  }
                ]}
                value={deleteWorkerInput}
                onChangeText={setDeleteWorkerInput}
                placeholder={`Type ${deleteWorkerTarget?.name} to confirm`}
                placeholderTextColor={COLORS.textDisabled}
                autoCapitalize="words"
              />

              {(() => {
                const isMatched = deleteWorkerInput.trim().toLowerCase() === (deleteWorkerTarget?.name || '').trim().toLowerCase();
                return (
                  <TouchableOpacity
                    style={[styles.confirmDeleteBtn, (!isMatched || deleteWorkerLoading) && styles.confirmDeleteBtnDisabled]}
                    disabled={!isMatched || deleteWorkerLoading}
                    onPress={async () => {
                      setDeleteWorkerLoading(true);
                      try {
                        const targetId = deleteWorkerTarget.id || deleteWorkerTarget._id;
                        const res = await deleteUser(targetId);
                        if (res?.success) {
                          const deletedName = deleteWorkerTarget.name;
                          setDeleteWorkerTarget(null);
                          setDeleteWorkerInput('');
                          Alert.alert('Worker Account Deleted', `The officer account for ${deletedName} has been permanently deleted from the system.`);
                        } else {
                          Alert.alert('Could not delete account', res?.error || 'Please contact system support.');
                        }
                      } catch (err) {
                        Alert.alert('Error', err.message || 'Failed to delete worker account.');
                      } finally {
                        setDeleteWorkerLoading(false);
                      }
                    }}
                  >
                    <Text style={styles.confirmDeleteBtnTxt}>
                      {deleteWorkerLoading ? 'Deleting Account…' : 'Permanently Delete Officer Account'}
                    </Text>
                  </TouchableOpacity>
                );
              })()}

              <TouchableOpacity
                style={styles.cancelBtn}
                onPress={() => { setDeleteWorkerTarget(null); setDeleteWorkerInput(''); }}
              >
                <Text style={styles.cancelBtnTxt}>Cancel & Keep Account</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Enlarged Evidence Photo Modal */}
      {fullEvidencePhoto && (
        <Modal visible={!!fullEvidencePhoto} transparent animationType="fade" onRequestClose={() => setFullEvidencePhoto(null)}>
          <View style={styles.photoOverlay}>
            <TouchableOpacity style={StyleSheet.absoluteFillObject} activeOpacity={1} onPress={() => setFullEvidencePhoto(null)} />
            <View style={styles.photoModalCard}>
              <View style={styles.photoModalHeader}>
                <Text style={styles.photoModalTitle}>Attached Incident Evidence</Text>
                <TouchableOpacity onPress={() => setFullEvidencePhoto(null)} style={styles.closePhotoBtn}>
                  <X size={20} color="#FFFFFF" />
                </TouchableOpacity>
              </View>
              <Image source={authorizedImageSource(fullEvidencePhoto)} style={styles.fullEvidenceImg} resizeMode="contain" />
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
}

function KPICard({ value, label, color }) {
  return (
    <View style={[cardStyle, styles.kpiCard]}>
      <Text style={[styles.kpiVal, color && { color }]}>{value}</Text>
      <Text style={styles.kpiLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root:          { flex: 1, backgroundColor: COLORS.bgRoot },
  tabs:          { flexDirection: 'row', marginHorizontal: S.xl, marginBottom: S.sm, backgroundColor: COLORS.bgCard, borderRadius: R.md, padding: 4 },
  tab:           { flex: 1, paddingVertical: S.sm, alignItems: 'center', borderRadius: R.sm },
  tabActive:     { backgroundColor: COLORS.bgInput },
  tabTxt:        { color: COLORS.textMuted, fontSize: 13, fontWeight: '600' },
  tabTxtActive:  { color: COLORS.textPrimary },
  scroll:        { flex: 1, paddingHorizontal: S.xl },
  greeting:      { color: COLORS.textPrimary, fontSize: 18, fontWeight: '800', marginTop: S.sm, marginBottom: S.sm },
  sosBanner:     { flexDirection: 'row', alignItems: 'center', gap: S.sm, backgroundColor: COLORS.sos, borderRadius: R.md, padding: S.lg, marginBottom: S.md, ...shadows.sos },
  priorityAlerts:{ backgroundColor: COLORS.bgCard, borderColor: P.dangerBorder, borderWidth: 1, borderRadius: R.md, padding: S.md, marginBottom: S.md },
  priorityHeader:{ flexDirection: 'row', alignItems: 'center', gap: S.xs, marginBottom: S.sm },
  priorityTitle:{ color: COLORS.textPrimary, fontSize: 14, fontWeight: '800', flex: 1 },
  priorityCount:{ color: P.danger, fontSize: 11, fontWeight: '700' },
  priorityCard:{ flexDirection: 'row', alignItems: 'center', borderLeftWidth: 4, borderRadius: R.sm, padding: S.sm, marginTop: S.xs, gap: S.sm },
  priorityCardTitle:{ fontSize: 12, fontWeight: '800' },
  priorityCardDetail:{ color: COLORS.textSecondary, fontSize: 11, marginTop: 3 },
  priorityCardTime:{ color: COLORS.textMuted, fontSize: 10, fontWeight: '700' },
  sosBannerTxt:  { color: COLORS.white, fontSize: 14, fontWeight: '800', flex: 1 },
  kpiRow:        { flexDirection: 'row', gap: S.sm, marginBottom: S.lg },
  kpiCard:       { flex: 1, padding: S.md, alignItems: 'center' },
  kpiVal:        { color: COLORS.textPrimary, fontSize: 22, fontWeight: '800' },
  kpiLabel:      { color: COLORS.textMuted, fontSize: 10, marginTop: 2 },
  sectionTitle:  { ...TYPE.label, marginBottom: S.md },
  guardSectionHeader:{ flexDirection: 'row', alignItems: 'center', gap: S.sm, marginBottom: S.md },
  addSiteButton: { backgroundColor: COLORS.bgInput, borderWidth: 1, borderColor: COLORS.brand, borderRadius: R.md, paddingHorizontal: S.md, paddingVertical: S.sm },
  addSiteButtonText: { color: COLORS.brand, fontSize: 12, fontWeight: '800' },
  addGuardButton:{ backgroundColor: COLORS.brand, borderRadius: R.md, paddingHorizontal: S.md, paddingVertical: S.sm },
  addGuardButtonText:{ color: COLORS.white, fontSize: 12, fontWeight: '800' },
  emptyHint:     { color: COLORS.textDisabled, fontSize: 13, textAlign: 'center', marginTop: S.xl },
  guardCard:     { marginBottom: S.md },
  guardCardActive:{ borderColor: COLORS.brand },
  guardTop:      { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: S.sm },
  guardInfo:     { flexDirection: 'row', alignItems: 'center', gap: S.md },
  statusDot:     { width: 10, height: 10, borderRadius: 5 },
  guardName:     { color: COLORS.textPrimary, fontSize: 15, fontWeight: '700' },
  guardBadge:    { color: COLORS.textMuted, fontSize: 11, marginTop: 1 },
  statusPill:    { borderRadius: R.full, paddingHorizontal: S.md, paddingVertical: S.xs },
  pillOn:        { backgroundColor: COLORS.okBg },
  pillOff:       { backgroundColor: COLORS.upcomingBg },
  pillTxt:       { fontSize: 10, fontWeight: '800' },
  pillTxtOn:     { color: COLORS.ok },
  pillTxtOff:    { color: COLORS.textDisabled },
  siteRow:       { flexDirection: 'row', alignItems: 'center', gap: S.xs, marginBottom: S.xs },
  siteTxt:       { color: COLORS.textMuted, fontSize: 12 },
  sessionDetail: { color: COLORS.textMuted, fontSize: 12, marginBottom: S.xs },
  guardStatsRow: { flexDirection: 'row', gap: S.lg, marginBottom: S.xs },
  guardStat:     { color: COLORS.textSecondary, fontSize: 12 },
  lastCC:        { color: COLORS.textDisabled, fontSize: 11, marginBottom: S.xs },
  guardCardFooter:{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: S.sm, paddingTop: S.sm, borderTopWidth: 1, borderTopColor: COLORS.borderSubtle },
  tapHint:       { color: COLORS.brand, fontSize: 11, fontWeight: '600' },
  manualLogBtn:  { flexDirection: 'row', alignItems: 'center', gap: S.xs, backgroundColor: COLORS.infoBg, borderRadius: R.sm, paddingHorizontal: S.md, paddingVertical: S.xs },
  manualLogBtnTxt:{ color: COLORS.info, fontSize: 12, fontWeight: '700' },
  alertsHeader:  { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: S.sm, marginBottom: S.md },
  markAll:       { color: COLORS.info, fontSize: 13 },
  emptyAlerts:   { alignItems: 'center', marginTop: S.huge, gap: S.md },
  emptyAlertsTxt:{ color: COLORS.textDisabled, fontSize: 14 },
  alertCard:     { borderRadius: R.md, padding: S.md, borderWidth: 1, flexDirection: 'row', alignItems: 'flex-start', marginBottom: S.sm, ...shadows.sm },
  alertSevBadge: { borderRadius: R.xs, paddingHorizontal: S.sm, paddingVertical: 3, alignSelf: 'flex-start' },
  alertSevTxt:   { color: COLORS.white, fontSize: 9, fontWeight: '900', letterSpacing: 0.5 },
  alertMsg:      { fontSize: 13, fontWeight: '700', lineHeight: 18 },
  alertDetail:   { color: COLORS.textSecondary, fontSize: 12, marginTop: 2 },
  alertNote:     { color: COLORS.textMuted, fontSize: 11, marginTop: 2, fontStyle: 'italic' },
  alertTime:     { color: COLORS.textDisabled, fontSize: 11, marginTop: S.xs },
  unreadDot:     { width: 8, height: 8, borderRadius: 4, alignSelf: 'center', marginLeft: S.sm },
  sosBadge:      { flexDirection: 'row', alignItems: 'center', gap: S.xs, backgroundColor: COLORS.sos, borderRadius: R.full, paddingHorizontal: S.sm, paddingVertical: S.xs },
  sosBadgeTxt:   { color: COLORS.white, fontSize: 10, fontWeight: '900' },
  alertIconBtn:  { position: 'relative', padding: S.xs },
  badge:         { position: 'absolute', top: 0, right: 0, backgroundColor: COLORS.missed, borderRadius: 8, minWidth: 16, height: 16, alignItems: 'center', justifyContent: 'center' },
  badgeText:     { color: COLORS.white, fontSize: 9, fontWeight: '800' },
  modalOverlay:  { flex: 1, backgroundColor: COLORS.bgOverlay, justifyContent: 'flex-end' },
  keyboardFormContent: { flexGrow: 1, justifyContent: 'center', paddingVertical: S.md },
  modalCard:     { backgroundColor: COLORS.bgCard, borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl, padding: S.xxl, borderWidth: 1, borderColor: COLORS.borderSubtle, ...shadows.lg },
  createGuardSheet:{ width: '100%', maxHeight: '92%', backgroundColor: COLORS.bgCard, borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl, padding: S.xxl, borderTopWidth: 0.5, borderColor: COLORS.borderSubtle },
  guardFieldsRow:{ flexDirection: 'row', gap: S.md, marginBottom: S.md },
  accountInput:  { backgroundColor: COLORS.bgInput, borderWidth: 0.5, borderColor: COLORS.borderSubtle, borderRadius: R.md, paddingHorizontal: S.md, paddingVertical: 11, color: COLORS.textPrimary, fontSize: 14, marginBottom: S.md },
  modalTitle:    { ...TYPE.subtitle, marginBottom: S.xs },
  modalSub:      { color: COLORS.textMuted, fontSize: 13, lineHeight: 20, marginBottom: S.lg },
  fieldLabel:    { color: COLORS.textSecondary, fontSize: 12, fontWeight: '600', marginBottom: S.sm, textTransform: 'uppercase', letterSpacing: 0.5 },
  typeRow:       { flexDirection: 'row', gap: S.sm, marginBottom: S.lg, flexWrap: 'wrap' },
  typePill:      { backgroundColor: COLORS.bgInput, borderRadius: R.full, paddingHorizontal: S.lg, paddingVertical: S.sm, borderWidth: 1, borderColor: COLORS.borderMid },
  typePillActive:{ backgroundColor: COLORS.brand, borderColor: COLORS.brand },
  typePillTxt:   { color: COLORS.textMuted, fontSize: 13 },
  typePillTxtActive:{ color: COLORS.white, fontWeight: '700' },
  noteInput:     { backgroundColor: COLORS.bgInput, borderWidth: 1, borderColor: COLORS.borderMid, borderRadius: R.md, padding: S.md, color: COLORS.textPrimary, fontSize: 14, minHeight: 60 },
  submitBtn:     { backgroundColor: COLORS.brand, borderRadius: R.md, paddingVertical: 14, alignItems: 'center', marginTop: S.lg },
  submitBtnTxt:  { color: COLORS.white, fontSize: 15, fontWeight: '800' },
  cancelBtn:     { backgroundColor: COLORS.bgInput, borderRadius: R.md, paddingVertical: 12, alignItems: 'center', marginTop: S.sm },
  cancelBtnTxt:  { color: COLORS.textSecondary, fontSize: 14 },
  btnDisabled:   { opacity: 0.6 },
  alertDetailCard: { backgroundColor: COLORS.bgCard, borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl, padding: S.xxl, borderWidth: 1, borderColor: COLORS.borderSubtle, maxHeight: '90%', ...shadows.lg },
  alertDetailHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: S.sm },
  alertDetailTitle: { fontSize: 17, fontWeight: '800', lineHeight: 22, marginTop: 4 },
  alertDetailTime: { fontSize: 12, color: COLORS.textMuted, marginTop: 2, marginBottom: S.md },
  telemetryCard: { backgroundColor: COLORS.bgInput, borderRadius: R.md, padding: S.md, borderWidth: 1, borderColor: COLORS.borderSubtle, gap: 6, marginBottom: S.md },
  telemetryRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  telemetryLabel: { fontSize: 11, fontWeight: '800', color: COLORS.textMuted, letterSpacing: 0.5 },
  telemetryVal: { fontSize: 13, fontWeight: '700', color: COLORS.textPrimary },
  alertMessageBox: { backgroundColor: 'rgba(255,255,255,0.03)', borderRadius: R.md, padding: S.md, borderWidth: 1, borderColor: COLORS.borderSubtle, marginBottom: S.md },
  alertMessageTxt: { color: COLORS.textPrimary, fontSize: 13, lineHeight: 20 },
  alertNoteBox: { backgroundColor: 'rgba(245,158,11,0.08)', borderRadius: R.md, padding: S.md, borderWidth: 1, borderColor: 'rgba(245,158,11,0.25)', marginBottom: S.md },
  alertNoteLabel: { fontSize: 10, fontWeight: '800', color: COLORS.warn, letterSpacing: 0.5, marginBottom: 4 },
  alertNoteContent: { fontSize: 13, color: COLORS.textPrimary, fontStyle: 'italic', lineHeight: 19 },
  actionPrimaryBtn: { backgroundColor: COLORS.brand, borderRadius: R.md, paddingVertical: 14, alignItems: 'center' },
  actionPrimaryTxt: { color: COLORS.white, fontSize: 14, fontWeight: '800' },
  actionSecondaryBtn: { backgroundColor: COLORS.bgInput, borderRadius: R.md, paddingVertical: 13, alignItems: 'center', borderWidth: 1, borderColor: COLORS.brand },
  actionSecondaryTxt: { color: COLORS.brand, fontSize: 13, fontWeight: '700' },
  alertPhotoSection: { backgroundColor: COLORS.bgInput, borderRadius: R.md, padding: S.md, borderWidth: 1, borderColor: COLORS.borderSubtle, marginBottom: S.md },
  alertPhotoHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 },
  alertPhotoTitle: { fontSize: 11, fontWeight: '800', color: P.blueLight, letterSpacing: 0.5 },
  alertPhotoWrap: { borderRadius: R.sm, overflow: 'hidden', borderWidth: 1, borderColor: COLORS.borderMid, position: 'relative' },
  alertPhotoImg: { width: '100%', height: 180 },
  alertPhotoZoomBadge: { position: 'absolute', bottom: 8, right: 8, backgroundColor: 'rgba(15,23,42,0.8)', paddingHorizontal: 8, paddingVertical: 4, borderRadius: R.xs },
  alertPhotoZoomTxt: { color: COLORS.white, fontSize: 10, fontWeight: '700' },
  deleteWorkerCard: { backgroundColor: COLORS.bgCard, borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl, padding: S.lg, borderWidth: 1, borderColor: COLORS.borderSubtle, alignSelf: 'stretch', ...shadows.lg },
  deleteWorkerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: S.md },
  deleteWorkerIconWrap: { width: 48, height: 48, borderRadius: 24, backgroundColor: 'rgba(239, 68, 68, 0.15)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(239, 68, 68, 0.3)' },
  deleteWorkerTitle: { fontSize: 18, fontWeight: '800', color: P.danger, marginBottom: 4 },
  deleteWorkerSub: { color: COLORS.textMuted, fontSize: 12, lineHeight: 18, marginBottom: S.md },
  deleteWorkerSummary: { backgroundColor: COLORS.bgInput, borderRadius: R.md, padding: S.md, borderWidth: 1, borderColor: COLORS.borderSubtle, marginBottom: S.md },
  deleteWorkerName: { fontSize: 15, fontWeight: '800', color: COLORS.textPrimary },
  deleteWorkerBadge: { fontSize: 12, color: COLORS.textMuted, marginTop: 2 },
  deleteWorkerPrompt: { fontSize: 12, color: COLORS.textSecondary, marginBottom: 4 },
  deleteWorkerExpectedName: { fontSize: 13, fontWeight: '800', color: COLORS.textPrimary, marginBottom: S.md },
  confirmDeleteBtn: { backgroundColor: P.danger, borderRadius: R.md, paddingVertical: 14, alignItems: 'center', marginBottom: 4 },
  confirmDeleteBtnDisabled: { opacity: 0.4 },
  confirmDeleteBtnTxt: { color: COLORS.white, fontSize: 14, fontWeight: '800' },
  photoOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', justifyContent: 'center', alignItems: 'center', padding: S.lg },
  photoModalCard: { width: '100%', maxHeight: '90%', alignItems: 'center' },
  photoModalHeader: { width: '100%', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  photoModalTitle: { color: COLORS.white, fontSize: 16, fontWeight: '800' },
  closePhotoBtn: { padding: 6, borderRadius: R.full, backgroundColor: 'rgba(255,255,255,0.2)' },
  fullEvidenceImg: { width: '100%', height: 380, borderRadius: R.md },
});
