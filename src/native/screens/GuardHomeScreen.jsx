/**
 * GuardHomeScreen — Tactical Command Center
 * Live clock as visual centrepiece with blue glow pulse while on shift.
 * Next-Up card, SOS pulsing FAB, offline indicator.
 */
import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView,
  Alert, Modal, Animated, Vibration, Platform,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import NetInfo from '@react-native-community/netinfo';
import {
  AlertOctagon, PhoneCall, ShieldCheck, MapPin, Clock,
  Calendar, CheckCircle2, ChevronRight, AlertTriangle, Radio
} from 'lucide-react-native';
import * as Location from 'expo-location';
import { useApp, formatTime, formatDate } from '../../context/AppContext';
import { AppHeader } from '../components/AppHeader';
import { GuardLogoutButton } from '../components/GuardLogoutButton';
import { EmptyState } from '../components/EmptyState';
import {
  P, SP, BR, FONT, SH_TOKENS, GR, card, SCREEN, TAB_H, statusToken,
} from '../../ds';
import { enqueue } from '../../services/offlineQueue';
import { apiPost } from '../../services/api';
import { registerPushNotifications } from '../../services/pushNotifications';
import { getUKDayKey, getUKDateKey } from '../../utils/scheduleDates';

function ukWallClockToDate(dateKey, time) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  let candidate = Date.UTC(year, month - 1, day, hour, minute);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(candidate)).map(part => [part.type, part.value]));
    const rendered = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    candidate -= rendered - candidate;
  }
  return new Date(candidate);
}

function getShiftBookingWindow(shift, now) {
  if (!shift?.start || !shift?.end) return null;
  const dateKey = getUKDateKey(now);
  const startAt = ukWallClockToDate(dateKey, shift.start);
  let endAt = ukWallClockToDate(dateKey, shift.end);
  if (endAt <= startAt) endAt = new Date(endAt.getTime() + 86400000);
  return { opensAt: new Date(startAt.getTime() - 15 * 60000), startAt, endAt };
}

export function GuardHomeScreen({ navigation }) {
  const {
    currentUser, sites, logout,
    getGuardActiveSession, bookOn, bookOff,
    getTodayCheckCalls, getTodayPatrols,
    activeCheckCall, shiftEndWarning, setShiftEndWarning,
    antiIdlePrompt,
    rosters, addAlert, checkCalls,
    getGuardTodayShifts, getGuardRosters,
  } = useApp();

  const [now, setNow]                       = useState(new Date());
  const [isOnline, setIsOnline]             = useState(true);
  const [bookingLoading, setBookingLoading] = useState(false);
  const [showBookOff, setShowBookOff]       = useState(false);
  const [showSosConfirm, setShowSosConfirm] = useState(false);
  const [sosLoading, setSosLoading]         = useState(false);
  const [sosSent, setSosSent]               = useState(false);
  const [selectedShiftSiteId, setSelectedShiftSiteId] = useState(null);

  // Animations
  const clockGlow   = useRef(new Animated.Value(0)).current;
  const sosPulse    = useRef(new Animated.Value(1)).current;
  const sosShake    = useRef(new Animated.Value(0)).current;
  const checkBanner = useRef(new Animated.Value(0)).current;

  const gId = currentUser?.id || currentUser?._id;
  const activeSession = getGuardActiveSession(gId);
  const todayShifts   = getGuardTodayShifts ? getGuardTodayShifts(gId) : [];
  const effectiveSiteId = activeSession ? activeSession.siteId : (selectedShiftSiteId || todayShifts[0]?.siteId || currentUser?.siteId || sites[0]?.id);
  const site          = sites.find(s => s.id === effectiveSiteId || s._id === effectiveSiteId);
  const todayCC       = getTodayCheckCalls(gId);
  const todayPatrols  = getTodayPatrols(gId);
  const donePatrols   = todayPatrols.filter(p => p.finishedAt).length;

  // Today's roster shift
  const todayKey    = getUKDayKey(now);
  const matchedTodayShift = todayShifts.find(s => String(s.siteId) === String(effectiveSiteId)) || todayShifts[0];
  const bookingWindow = getShiftBookingWindow(matchedTodayShift, now);
  const canBookOn = !!matchedTodayShift && !!bookingWindow && now >= bookingWindow.opensAt && now <= bookingWindow.endAt;
  const bookingHint = !matchedTodayShift
    ? 'No Duty Scheduled Today'
    : now < bookingWindow.opensAt
      ? `Book-on available at ${bookingWindow.opensAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} (15 minutes before shift)`
      : now > bookingWindow.endAt ? 'This shift has ended. Contact your manager.' : '';
  const shiftToday = matchedTodayShift
    ? { start: matchedTodayShift.start, end: matchedTodayShift.end }
    : (() => {
        const found = (rosters || []).find(r => {
          const rGid = String(r.guardId?._id || r.guardId?.id || r.guardId || '');
          if (rGid !== String(gId)) return false;
          const diff = (new Date(getUKDateKey(now) + 'T12:00:00Z') - new Date(r.weekStartDate + 'T12:00:00Z')) / 86400000;
          return diff >= 0 && diff < 7 && r.days?.[todayKey];
        });
        return found?.days?.[todayKey] || null;
      })();

  // Next check call time
  const nextCheckCallTime = (() => {
    if (!activeSession) return null;
    const bookedOn = new Date(activeSession.bookedOnAt);
    const msElapsed = Date.now() - bookedOn.getTime();
    const nextMs = Math.ceil(msElapsed / 3600000) * 3600000;
    return new Date(bookedOn.getTime() + nextMs);
  })();

  // ── Clock tick ────────────────────────────────────────────────────────────
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  // ── Ensure push notification token is registered on screen mount ──────────
  useEffect(() => {
    registerPushNotifications().catch(() => {});
  }, []);

  // ── Clock glow pulse while on shift ──────────────────────────────────────
  useEffect(() => {
    if (!activeSession) { clockGlow.setValue(0); return; }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(clockGlow, { toValue: 1, duration: 1800, useNativeDriver: false }),
        Animated.timing(clockGlow, { toValue: 0.3, duration: 1800, useNativeDriver: false }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [!!activeSession]);

  // ── SOS FAB pulse ─────────────────────────────────────────────────────────
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(sosPulse, { toValue: 1.10, duration: 800, useNativeDriver: true }),
        Animated.timing(sosPulse, { toValue: 1,    duration: 800, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, []);

  // ── Check call banner slide-in ────────────────────────────────────────────
  useEffect(() => {
    if (activeCheckCall) {
      Animated.spring(checkBanner, { toValue: 1, friction: 7, tension: 50, useNativeDriver: true }).start();
    } else {
      Animated.timing(checkBanner, { toValue: 0, duration: 200, useNativeDriver: true }).start();
    }
  }, [!!activeCheckCall]);

  // ── Connectivity ──────────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = NetInfo.addEventListener(s => setIsOnline(!!(s.isConnected && s.isInternetReachable)));
    return unsub;
  }, []);

  // Periodic geofence monitoring during active shift
  useEffect(() => {
    if (!activeSession) return undefined;
    let cancelled = false;

    const checkGeofence = async () => {
      try {
        const { status } = await Location.getForegroundPermissionsAsync();
        if (status !== 'granted') return;
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        if (cancelled || !loc?.coords) return;
        await apiPost('/api/shifts/geofence-breach', {
          latitude: loc.coords.latitude,
          longitude: loc.coords.longitude,
          siteId: activeSession.siteId,
        });
      } catch (_) {
        // silent background check
      }
    };

    const interval = setInterval(checkGeofence, 60000);
    const timeout = setTimeout(checkGeofence, 20000);

    return () => {
      cancelled = true;
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [activeSession?.id, activeSession?._id, activeSession?.siteId]);

  const handleBookOn = async () => {
    if (!effectiveSiteId) {
      Alert.alert('No Site Assigned', 'Contact your manager to be assigned to a site.');
      return;
    }
    if (!canBookOn) {
      Alert.alert('No Duty Scheduled', bookingHint || 'You have no duty scheduled for this week. Contact your manager to be placed on the roster.');
      return;
    }
    setBookingLoading(true);
    try {
      let coords = null;
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status === 'granted') {
          const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High, timeInterval: 5000 });
          coords = { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
        } else {
          Alert.alert(
            'Location Permission Required',
            'Observant needs your location to verify you are on site before booking on. Please enable location access in your phone Settings.',
            [{ text: 'OK' }]
          );
          setBookingLoading(false);
          return;
        }
      } catch (locErr) {
        console.warn('[GuardHome] Location fetch error:', locErr.message);
        Alert.alert(
          'Could Not Get Location',
          'Unable to determine your GPS location. Please ensure location services are enabled and try again.',
          [{ text: 'OK' }]
        );
        setBookingLoading(false);
        return;
      }

      const currentSite = sites?.find(s => String(s.id || s._id) === String(effectiveSiteId));
      const sLat = currentSite?.latitude != null ? Number(currentSite.latitude) : (currentSite?.location?.coordinates?.[1] ? Number(currentSite.location.coordinates[1]) : null);
      const sLng = currentSite?.longitude != null ? Number(currentSite.longitude) : (currentSite?.location?.coordinates?.[0] ? Number(currentSite.location.coordinates[0]) : null);
      const allowedRadius = currentSite?.geofenceRadiusMetres || 250;

      if (sLat != null && sLng != null) {
        if (!coords) {
          Alert.alert('Location Required', 'GPS location is required to verify that you are on site before booking on. Please enable location permissions.');
          setBookingLoading(false);
          return;
        }
        const rad = deg => deg * Math.PI / 180;
        const dLat = rad(sLat - coords.latitude);
        const dLon = rad(sLng - coords.longitude);
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(coords.latitude)) * Math.cos(rad(sLat)) * Math.sin(dLon / 2) ** 2;
        const distance = Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
        if (distance > allowedRadius) {
          Alert.alert(
            'Outside Site Parameter',
            `You are approximately ${distance}m away from ${currentSite.name}.\n\nYou must be physically within the defined site boundary (${allowedRadius}m) to book on duty.`
          );
          setBookingLoading(false);
          return;
        }
      }

      await bookOn(gId, effectiveSiteId, coords);
    } catch (error) {
      Alert.alert('Cannot Book On', error?.message || 'No duty scheduled for this time.');
    } finally {
      setBookingLoading(false);
    }
  };

  const handleBookOff = async () => {
    if (!activeSession) return;
    setShowBookOff(false);
    setBookingLoading(true);
    const res = await bookOff(activeSession.id || activeSession._id, { isEarlyOverride: true, override: true });
    setBookingLoading(false);
    if (res && !res.success) {
      Alert.alert('Cannot Book Off', res.error || 'Could not complete book off.');
    }
  };

  const triggerSosShake = () => {
    sosShake.setValue(0);
    Animated.sequence([
      Animated.timing(sosShake, { toValue: 14, duration: 50, useNativeDriver: true }),
      Animated.timing(sosShake, { toValue: -14, duration: 50, useNativeDriver: true }),
      Animated.timing(sosShake, { toValue: 10, duration: 50, useNativeDriver: true }),
      Animated.timing(sosShake, { toValue: -10, duration: 50, useNativeDriver: true }),
      Animated.timing(sosShake, { toValue: 0, duration: 50, useNativeDriver: true }),
    ]).start();
  };

  const handleSos = async () => {
    setShowSosConfirm(false);
    setSosLoading(true);
    Vibration.vibrate([0, 500, 200, 500, 200, 500]);
    triggerSosShake();

    if (!isOnline) {
      await enqueue({ url: '/api/sos/trigger', method: 'POST', body: { note: 'SOS offline' }, label: 'SOS' });
      setSosLoading(false);
      setSosSent(true);
      return;
    }
    await addAlert?.({
      type: 'sos', siteId: activeSession?.siteId || effectiveSiteId, guardId: gId,
      title: `🚨 SOS — ${currentUser?.name}`,
      message: `URGENT: ${currentUser?.name} (${currentUser?.badgeNumber}) triggered emergency alert.`,
    });
    setSosLoading(false);
    setSosSent(true);
  };

  const greeting = () => {
    const h = now.getHours();
    return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  };

  const glowOpacity = clockGlow.interpolate({ inputRange: [0, 1], outputRange: [0, 1] });

  return (
    <View style={s.root}>
      <StatusBar style={showSosConfirm || sosSent ? 'light' : 'dark'} />
      <AppHeader
        right={<View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {!isOnline ? <View style={s.offlinePill}><View style={s.offlineDot} /><Text style={s.offlineTxt}>OFFLINE</Text></View> : null}
          <GuardLogoutButton />
        </View>}
      />

      <ScrollView
        style={s.scroll}
        contentContainerStyle={[s.scrollContent, { paddingBottom: TAB_H + SP.px64 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* ── Greeting ── */}
        <Text style={s.greeting}>{greeting()}</Text>
        <Text style={s.name}>{currentUser?.name}</Text>
        <Text style={s.badge}>{currentUser?.badgeNumber}  ·  {site?.name || 'No site assigned'}</Text>

        {/* ── LIVE CLOCK (centrepiece) ── */}
        <View style={s.clockWrap}>
          {/* Radial glow — only visible when on shift */}
          <Animated.View style={[s.clockGlowRing, { opacity: glowOpacity }]}>
            <LinearGradient
              colors={['rgba(27,79,190,0.0)', 'rgba(27,79,190,0.30)', 'rgba(27,79,190,0.0)']}
              style={s.clockGlowInner}
            />
          </Animated.View>

          <Text style={[s.clock, activeSession && s.clockActive]}>
            {now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </Text>
          <Text style={s.clockDate}>{formatDate(now)}</Text>

          {activeSession && (
            <View style={s.onShiftBadge}>
              <View style={s.onShiftDot} />
              <Text style={s.onShiftTxt}>ON SHIFT</Text>
            </View>
          )}
        </View>

        {/* ── Shift end warning ── */}
        {shiftEndWarning && (
          <TouchableOpacity style={s.warnBanner} onPress={() => setShiftEndWarning(false)}>
            <LinearGradient colors={[P.warnSubtle, 'transparent']} style={StyleSheet.absoluteFillObject} />
            <View style={s.warnStripe} />
            <Text style={s.warnTxt}>⏰  Shift ending soon — remember to Book Off.</Text>
          </TouchableOpacity>
        )}

        {/* ── Anti-idle prompt ── */}
        {antiIdlePrompt && activeSession && (
          <View style={s.antiIdleCard}>
            <LinearGradient colors={[P.warnSubtle, 'transparent']} style={StyleSheet.absoluteFillObject} />
            <View style={s.antiIdleLeft}>
              <Text style={s.antiIdleTitle}>Surprise Patrol Check</Text>
              <Text style={s.antiIdleSub}>Start patrolling now to stay ahead of schedule.</Text>
            </View>
            <TouchableOpacity style={s.antiIdleGoBtn} onPress={() => navigation.navigate('Patrol')}>
              <Text style={s.antiIdleGoBtnTxt}>GO →</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* ── Active check call banner ── */}
        {activeCheckCall && (
          <Animated.View style={[s.checkCallBanner, {
            transform: [{ scale: checkBanner.interpolate({ inputRange: [0,1], outputRange: [0.95,1] }) }],
            opacity: checkBanner,
          }]}>
            <LinearGradient colors={['#1B3A8C', '#122870']} style={StyleSheet.absoluteFillObject} />
            <View style={s.checkCallPulse} />
            <View style={s.checkCallContent}>
              <Text style={s.checkCallTitle}>CHECK CALL</Text>
              <Text style={s.checkCallSub}>Is everything okay on site? Tap to respond.</Text>
            </View>
            <TouchableOpacity style={s.checkCallArrow} onPress={() => navigation.navigate('Check Call')}>
              <Text style={s.checkCallArrowTxt}>→</Text>
            </TouchableOpacity>
          </Animated.View>
        )}

        {/* ── Shift status card ── */}
        {activeSession ? (
          <View style={s.shiftCard}>
            <LinearGradient colors={['#FFFFFF', '#F4F6FA']} style={StyleSheet.absoluteFillObject} />
            <View style={s.shiftCardInner}>
              <View style={s.shiftRow}>
                <View style={[s.shiftAccent, { backgroundColor: P.ok }]} />
                <View>
                  <Text style={s.shiftLabel}>BOOKED ON</Text>
                  <Text style={s.shiftTime}>{formatTime(activeSession.bookedOnAt)}</Text>
                </View>
              </View>
              {shiftToday && (
                <View style={s.shiftRow}>
                  <View style={[s.shiftAccent, { backgroundColor: P.blue }]} />
                  <View>
                    <Text style={s.shiftLabel}>SCHEDULED</Text>
                    <Text style={s.shiftTime}>{shiftToday.start} – {shiftToday.end}</Text>
                  </View>
                </View>
              )}
              {activeSession.punctuality && !['on_time','unscheduled'].includes(activeSession.punctuality) && (
                <View style={s.punctualityPill}>
                  <Text style={s.punctualityTxt}>⚠  {activeSession.punctuality.replace(/_/g,' ').toUpperCase()}</Text>
                </View>
              )}
            </View>
          </View>
        ) : (
          <View style={s.offDutyCard}>
            <LinearGradient colors={['#FFFFFF', '#F4F6FA']} style={StyleSheet.absoluteFillObject} />
            <Text style={s.offDutyLabel}>CURRENTLY OFF DUTY</Text>
            {todayShifts.length > 0 ? (
              <View style={{ marginTop: 10, width: '100%', gap: 8 }}>
                <Text style={{ fontSize: 11, fontWeight: '700', color: P.sub, letterSpacing: 0.5 }}>
                  TODAY'S SCHEDULED SHIFTS ({todayShifts.length}):
                </Text>
                {todayShifts.map((sh, idx) => {
                  const isSelected = (selectedShiftSiteId || todayShifts[0]?.siteId) === sh.siteId;
                  return (
                    <TouchableOpacity
                      key={(sh.siteId || idx) + sh.start}
                      onPress={() => setSelectedShiftSiteId(sh.siteId)}
                      activeOpacity={0.7}
                      style={{
                        flexDirection: 'row',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: 12,
                        borderRadius: 10,
                        backgroundColor: isSelected ? 'rgba(56,189,248,0.12)' : '#F8FAFC',
                        borderWidth: 1.5,
                        borderColor: isSelected ? '#0284C7' : '#E2E8F0',
                      }}
                    >
                      <View style={{ flex: 1, paddingRight: 8 }}>
                        <Text style={{ fontWeight: '800', color: isSelected ? '#0284C7' : '#1E293B', fontSize: 13 }}>
                          {sh.siteName}
                        </Text>
                        <Text style={{ fontSize: 11, color: '#64748B', marginTop: 2 }} numberOfLines={1}>
                          {sh.siteAddress || 'Site assigned'}
                        </Text>
                      </View>
                      <View style={{ alignItems: 'flex-end' }}>
                        <Text style={{ fontWeight: '800', color: '#0F172A', fontSize: 13 }}>
                          {sh.start} – {sh.end}
                        </Text>
                        {isSelected && (
                          <Text style={{ fontSize: 10, fontWeight: '800', color: '#0284C7', marginTop: 2 }}>
                            {sh.acceptanceStatus === 'pending' ? 'AWAITING ACCEPTANCE' : sh.acceptanceStatus === 'declined' ? 'DECLINED' : 'SCHEDULED'}
                          </Text>
                        )}
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </View>
            ) : shiftToday ? (
              <Text style={s.offDutyTime}>Next shift: {shiftToday.start} – {shiftToday.end}</Text>
            ) : (
              <Text style={s.offDutyTime}>No shift scheduled today</Text>
            )}
          </View>
        )}

        <CheckCallTimeline
          calls={todayCC}
          activeSession={activeSession}
          now={now}
          onPress={() => navigation.navigate('Check Call')}
        />

        {/* ── Book On / Book Off CTA ── */}
        <TouchableOpacity
          style={[
            s.bookBtn,
            activeSession ? s.bookOffBtn : canBookOn ? s.bookOnBtn : s.btnDisabled,
          ]}
          onPress={activeSession ? () => {
            if (activeSession.scheduledEndAt && new Date() < new Date(activeSession.scheduledEndAt)) {
              Alert.alert('Shift Incomplete', 'You cannot book off before your time.');
              return;
            }
            setShowBookOff(true);
          } : canBookOn ? handleBookOn : () => {
            Alert.alert('No Duty Scheduled', bookingHint || 'You have no duty scheduled for this week. Contact your manager to be placed on the roster.');
          }}
          disabled={bookingLoading}
          activeOpacity={0.85}
        >
          <LinearGradient
            colors={activeSession ? [P.red, P.redDark] : canBookOn ? [P.ok, P.okDark] : ['#475569', '#334155']}
            start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}
            style={s.bookBtnGrad}
          >
            <Text style={s.bookBtnTxt}>
              {activeSession ? 'BOOK OFF DUTY' : canBookOn ? 'BOOK ON DUTY' : 'NO DUTY SCHEDULED'}
            </Text>
          </LinearGradient>
        </TouchableOpacity>
        {!activeSession && bookingHint ? <Text style={{ color: P.sub, textAlign: 'center', marginTop: -SP.px8, marginBottom: SP.px12, fontSize: 12, fontWeight: '700' }}>{bookingHint}</Text> : null}

        {/* ── NEXT UP OPERATIONS CARD (always populated) ── */}
        <View style={s.nextUpCard}>
          <LinearGradient colors={['#FFFFFF', '#F4F6FA']} style={StyleSheet.absoluteFillObject} />
          <View style={s.nextUpAccentLine} />
          {activeSession ? (
            <View style={s.nextUpContent}>
              <View style={s.nextUpHeader}>
                <View style={s.nextUpBadge}>
                  <Radio size={12} color={P.blueLight} />
                  <Text style={s.nextUpBadgeTxt}>NEXT OPERATIONAL EVENT</Text>
                </View>
                <Text style={s.nextUpCountdown}>
                  {nextCheckCallTime ? `Due ${formatTime(nextCheckCallTime)}` : 'On schedule'}
                </Text>
              </View>

              <View style={s.nextUpGrid}>
                <View style={s.nextUpCol}>
                  <View style={s.nextUpIconTitle}>
                    <Clock size={13} color={P.blueLight} />
                    <Text style={s.nextUpLabel}>CHECK CALL</Text>
                  </View>
                  <Text style={s.nextUpValue}>{nextCheckCallTime ? formatTime(nextCheckCallTime) : 'Pending'}</Text>
                  <Text style={s.nextUpSub}>10m response SLA</Text>
                </View>

                <View style={s.nextUpDivider} />

                <View style={s.nextUpCol}>
                  <View style={s.nextUpIconTitle}>
                    <ShieldCheck size={13} color={P.gold} />
                    <Text style={s.nextUpLabel}>PATROL TOUR</Text>
                  </View>
                  <Text style={s.nextUpValue}>
                    {(() => {
                      const now = new Date();
                      const currentHour = now.getHours();
                      const completedThisHour = todayPatrols.some(p => {
                        if (!p.finishedAt) return false;
                        const d = new Date(p.finishedAt);
                        return d.toDateString() === now.toDateString() && d.getHours() === currentHour;
                      });
                      if (!completedThisHour || donePatrols === 0) return 'Now Due';
                      const nextHour = new Date(now);
                      nextHour.setHours(currentHour + 1, 0, 0, 0);
                      const minsLeft = Math.max(1, Math.round((nextHour.getTime() - now.getTime()) / 60000));
                      const timeStr = nextHour.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                      return `${timeStr} (${minsLeft}m)`;
                    })()}
                  </Text>
                  <Text style={s.nextUpSub}>{site?.name ? `${site.name.slice(0, 14)}…` : 'Active site'}</Text>
                </View>
              </View>
            </View>
          ) : (
            <View style={s.nextUpContent}>
              <View style={s.nextUpHeader}>
                <View style={[s.nextUpBadge, { backgroundColor: P.goldSubtle, borderColor: P.goldBorder }]}>
                  <Calendar size={12} color={P.gold} />
                  <Text style={[s.nextUpBadgeTxt, { color: P.gold }]}>NEXT SCHEDULED SHIFT</Text>
                </View>
                <Text style={s.nextUpCountdown}>Standby</Text>
              </View>

              <View style={s.nextUpOffDutyRow}>
                <View style={{ flex: 1 }}>
                  <Text style={s.nextUpValue}>{shiftToday ? `${shiftToday.start} – ${shiftToday.end}` : 'No shift today'}</Text>
                  <Text style={s.nextUpSub}>{site?.name || 'Awaiting site dispatch'}</Text>
                </View>
                <TouchableOpacity
                  style={s.viewRosterBtn}
                  onPress={() => navigation.navigate('Shifts')}
                  activeOpacity={0.8}
                >
                  <Text style={s.viewRosterBtnTxt}>View Roster →</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        </View>

        {/* ── Recent check calls ── */}
        {todayCC.length > 0 ? (
          <View style={s.section}>
            <View style={s.sectionHeaderRow}>
              <Text style={s.sectionTitle}>TODAY'S OPERATIONS LOG</Text>
              <Text style={s.sectionSubBadge}>{todayCC.length} logged</Text>
            </View>
            {todayCC.slice().reverse().slice(0, 5).map(cc => {
              const tok = statusToken(cc.response || 'upcoming');
              return (
                <View key={cc.id||cc._id} style={s.ccRow}>
                  <View style={[s.ccAccent, { backgroundColor: tok.color }]} />
                  <Text style={s.ccTime}>{formatTime(cc.firedAt)}</Text>
                  <View style={s.ccContent}>
                    <Text style={[s.ccStatus, { color: tok.color }]}>
                      {cc.response === 'yes' ? '✓  All verified safe'
                      : cc.response === 'missed' ? '✗  Missed response SLA'
                      : cc.response === 'no' ? '⚠  Issue reported'
                      : '·  Response pending'}
                    </Text>
                    {cc.note ? <Text style={s.ccNoteText} numberOfLines={1}>{cc.note}</Text> : null}
                  </View>
                  <ChevronRight size={14} color={P.t4} />
                </View>
              );
            })}
          </View>
        ) : (
          <EmptyState
            icon="shield"
            title="Command Operations Standby"
            message="Check calls and patrol verification logs will appear here automatically throughout your shift."
            style={{ marginTop: SP.px16 }}
          />
        )}
      </ScrollView>

      {/* ── SOS Floating Button ── */}
      <Animated.View style={[s.sosFabWrap, { transform: [{ scale: sosPulse }, { translateX: sosShake }] }]}>
        <TouchableOpacity style={s.sosFab} onPress={() => setShowSosConfirm(true)} activeOpacity={0.9}>
          <LinearGradient colors={[P.redLight, P.red]} style={s.sosFabGrad}>
            <AlertOctagon size={24} color={P.white} />
            <Text style={s.sosFabTxt}>SOS</Text>
          </LinearGradient>
        </TouchableOpacity>
      </Animated.View>

      {/* ── FULL SCREEN SOS TAKEOVER — CONFIRMATION & TRIGGER ── */}
      <Modal visible={showSosConfirm} transparent={false} animationType="fade">
        <View style={s.sosFullscreen}>
          <LinearGradient
            colors={['#7F111B', '#5A0B12', '#3B070A']}
            style={StyleSheet.absoluteFillObject}
          />

          <View style={s.sosTakeoverBody}>
            {/* Pulsing Emergency Beacon */}
            <Animated.View style={{ transform: [{ scale: sosPulse }] }}>
              <View style={s.sosHeroBeacon}>
                <LinearGradient
                  colors={['rgba(255,45,85,0.4)', 'rgba(200,35,44,0.15)']}
                  style={StyleSheet.absoluteFillObject}
                />
                <AlertOctagon size={64} color={P.white} strokeWidth={2.2} />
              </View>
            </Animated.View>

            <Text style={s.sosTakeoverTitle}>EMERGENCY SOS</Text>
            <Text style={s.sosTakeoverSubtitle}>
              IMMEDIATE DURESS & THREAT BROADCAST
            </Text>

            <View style={s.sosTelemetryCard}>
              <View style={s.sosTelemetryRow}>
                <Text style={s.sosTelemetryKey}>OFFICER:</Text>
                <Text style={s.sosTelemetryVal}>{currentUser?.name} ({currentUser?.badgeNumber || 'SG-900'})</Text>
              </View>
              <View style={s.sosTelemetryRow}>
                <Text style={s.sosTelemetryKey}>LOCATION:</Text>
                <Text style={s.sosTelemetryVal}>{site?.name || 'On Site Active Geofence'}</Text>
              </View>
              <View style={s.sosTelemetryRow}>
                <Text style={s.sosTelemetryKey}>ESCALATION:</Text>
                <Text style={[s.sosTelemetryVal, { color: P.redLight }]}>Priority 1 Tactical Dispatch</Text>
              </View>
            </View>

            <Text style={s.sosTakeoverWarning}>
              Triggering this alert will dispatch an immediate high-priority alarm to your operations manager and security monitoring console.
            </Text>

            {/* Big Tactical Trigger Button */}
            <TouchableOpacity
              style={[s.sosTakeoverCta, sosLoading && { opacity: 0.6 }]}
              onPress={handleSos}
              disabled={sosLoading}
              activeOpacity={0.88}
            >
              <LinearGradient
                colors={['#FF2D55', '#C8232C']}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
                style={s.sosTakeoverCtaGrad}
              >
                <AlertOctagon size={24} color={P.white} />
                <Text style={s.sosTakeoverCtaTxt}>
                  {sosLoading ? 'DISPATCHING ALERT…' : 'TRANSMIT EMERGENCY SOS'}
                </Text>
              </LinearGradient>
            </TouchableOpacity>

            <TouchableOpacity
              style={s.sosTakeoverCancelBtn}
              onPress={() => setShowSosConfirm(false)}
            >
              <Text style={s.sosTakeoverCancelTxt}>Cancel — I am Safe & Secure</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── FULL SCREEN SOS TAKEOVER — "HELP IS ON THE WAY" REASSURANCE STATE ── */}
      <Modal visible={sosSent} transparent={false} animationType="fade">
        <View style={s.sosFullscreen}>
          <LinearGradient
            colors={['#7F111B', '#5A0B12', '#3B070A']}
            style={StyleSheet.absoluteFillObject}
          />

          <View style={s.sosTakeoverBody}>
            {/* Pulsing Beacon */}
            <Animated.View style={{ transform: [{ scale: sosPulse }] }}>
              <View style={[s.sosHeroBeacon, { borderColor: P.okBorder }]}>
                <LinearGradient
                  colors={['rgba(34,197,94,0.3)', 'rgba(34,197,94,0.1)']}
                  style={StyleSheet.absoluteFillObject}
                />
                <ShieldCheck size={64} color={P.ok} strokeWidth={2.2} />
              </View>
            </Animated.View>

            <View style={s.reassuranceBadge}>
              <View style={s.reassuranceDot} />
              <Text style={s.reassuranceBadgeTxt}>DISPATCH NOTIFIED & CONFIRMED</Text>
            </View>

            <Text style={s.sosSentHeroTitle}>HELP IS ON THE WAY</Text>
            <Text style={s.sosSentReassurance}>
              Your distress signal has been received at the central operations console. Emergency dispatch protocol has been initiated for your site.
            </Text>

            <View style={s.sosGuidanceCard}>
              <View style={s.sosGuidanceItem}>
                <Text style={s.sosGuidanceNum}>1</Text>
                <Text style={s.sosGuidanceTxt}>Remain in the safest possible position.</Text>
              </View>
              <View style={s.sosGuidanceItem}>
                <Text style={s.sosGuidanceNum}>2</Text>
                <Text style={s.sosGuidanceTxt}>Keep your device powered on and visible.</Text>
              </View>
              <View style={s.sosGuidanceItem}>
                <Text style={s.sosGuidanceNum}>3</Text>
                <Text style={s.sosGuidanceTxt}>Dispatch supervisor will establish voice contact.</Text>
              </View>
            </View>

            <TouchableOpacity
              style={s.sosSentResolveBtn}
              onPress={() => setSosSent(false)}
              activeOpacity={0.85}
            >
              <LinearGradient
                colors={[P.ok, P.okDark]}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
                style={s.sosSentResolveGrad}
              >
                <CheckCircle2 size={20} color={P.white} />
                <Text style={s.sosSentResolveTxt}>ALL CLEAR — I AM SAFE</Text>
              </LinearGradient>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── Book Off Confirm ── */}
      <Modal visible={showBookOff} transparent animationType="fade" onRequestClose={() => setShowBookOff(false)}>
        <View style={s.sheetOverlay}>
          <View style={s.sheet}>
            <LinearGradient colors={['#FFFFFF', '#F4F6FA']} style={StyleSheet.absoluteFillObject} />
            <View style={s.sheetHandle} />
            <Text style={s.sheetTitle}>End Shift?</Text>
            <Text style={s.sheetSub}>
              Duration: {activeSession ? getShiftDuration(activeSession.bookedOnAt) : '—'}
            </Text>
            <TouchableOpacity style={s.sheetConfirmBtn} onPress={handleBookOff}>
              <LinearGradient colors={[P.red, P.redDark]} start={{x:0,y:0}} end={{x:1,y:0}} style={s.sheetBtnGrad}>
                <Text style={s.sheetBtnTxt}>YES, BOOK OFF</Text>
              </LinearGradient>
            </TouchableOpacity>
            <TouchableOpacity style={s.sheetCancelBtn} onPress={() => setShowBookOff(false)}>
              <Text style={s.sheetCancelTxt}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function CheckCallTimeline({ calls, activeSession, now, onPress }) {
  const pulse = useRef(new Animated.Value(1)).current;
  const shiftStart = activeSession?.scheduledStart || activeSession?.scheduledStartTime || '';
  const startHour = /^\d{2}:\d{2}$/.test(shiftStart) ? Number(shiftStart.slice(0, 2)) : now.getHours();
  const firstHour = startHour >= 7 && startHour < 19 ? 7 : 19;
  const baseDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (firstHour === 19 && now.getHours() < 7) baseDate.setDate(baseDate.getDate() - 1);
  const slots = Array.from({ length: 13 }, (_, index) => {
    const hour = (firstHour + index) % 24;
    const date = new Date(baseDate);
    if (hour < firstHour) date.setDate(date.getDate() + 1);
    date.setHours(hour, 0, 0, 0);
    const matchingCall = calls.find(call => {
      // Count any responded call (yes, no/issue, or manually submitted) as done for this hour slot
      const isResponded = call.response === 'yes' || call.response === 'no' || call.isManualLog;
      if (!isResponded) return false;
      if (call.scheduledFor) {
        const sched = new Date(call.scheduledFor);
        if (!Number.isNaN(sched.getTime())) {
          if (sched.getHours() === hour || sched.getUTCHours() === hour) return true;
        }
      }
      const completedAt = new Date(call.respondedAt || call.responseTime || call.firedAt);
      if (Number.isNaN(completedAt.getTime())) return false;
      if (completedAt.getHours() === hour || completedAt.getUTCHours() === hour) return true;
      const diffMinutes = Math.abs(completedAt.getTime() - date.getTime()) / 60000;
      return diffMinutes <= 45;
    });
    const isCurrent = date.getHours() === now.getHours()
      && date.getDate() === now.getDate()
      && date.getMonth() === now.getMonth()
      && date.getFullYear() === now.getFullYear();
    const shiftBookedAt = activeSession?.bookedOnAt ? new Date(activeSession.bookedOnAt) : null;
    const isBeforeShift = shiftBookedAt && date.getTime() + 60 * 60 * 1000 <= shiftBookedAt.getTime();
    return {
      key: `${date.toISOString()}-${index}`,
      hour,
      date,
      done: Boolean(matchingCall),
      active: Boolean(activeSession && isCurrent && !matchingCall),
      missed: false,
      locked: Boolean(isBeforeShift || !activeSession || (date.getTime() > now.getTime() && !isCurrent && !matchingCall)),
    };
  });
  const completed = slots.filter(slot => slot.done).length;

  useEffect(() => {
    const activeSlot = slots.some(slot => slot.active);
    if (!activeSlot) { pulse.setValue(1); return undefined; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1.12, duration: 850, useNativeDriver: true }),
      Animated.timing(pulse, { toValue: 1, duration: 850, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [slots.some(slot => slot.active)]);

  const openTimeline = () => slots.some(slot => slot.active) && onPress?.();
  return (
    <View style={s.timelineCard}>
      <View style={s.timelineHeader}>
        <View>
          <Text style={s.timelineTitle}>SHIFT CHECK CALL PATH</Text>
          <Text style={s.timelineSub}>{completed} of 13 check calls completed</Text>
        </View>
        <View style={s.timelineCount}><Text style={s.timelineCountText}>{completed}/13</Text></View>
      </View>
      <View style={s.timelineList}>
        {slots.map((slot, index) => {
          const state = slot.done ? 'done' : slot.active ? 'active' : slot.missed ? 'missed' : 'locked';
          const content = (
            <>
              <View style={s.timelineRail}>
                {index < slots.length - 1 && <View style={[s.timelineLine, slot.done && s.timelineLineDone]} />}
                {slot.active ? (
                  <Animated.View style={[s.timelineNode, s.timelineNodeActive, { transform: [{ scale: pulse }] }]}><View style={s.timelineNodeDot} /></Animated.View>
                ) : (
                  <View style={[s.timelineNode, state === 'done' && s.timelineNodeDone, state === 'missed' && s.timelineNodeMissed, state === 'locked' && s.timelineNodeLocked]}>
                    <Text style={[s.timelineNodeMark, state === 'done' && s.timelineMarkDone, state === 'missed' && s.timelineMarkMissed]}>{state === 'done' ? '✓' : state === 'missed' ? '!' : ''}</Text>
                  </View>
                )}
              </View>
              <View style={s.timelineCopy}>
                <Text style={[s.timelineHour, state === 'active' && s.timelineHourActive, state === 'done' && s.timelineHourDone, state === 'missed' && s.timelineHourMissed]}>{`${String(slot.hour).padStart(2, '0')}:00`}</Text>
                <Text style={[s.timelineLabel, state === 'active' && s.timelineLabelActive, state === 'done' && s.timelineLabelDone, state === 'missed' && s.timelineLabelMissed]}>
                  {state === 'done' ? 'Check call completed' : state === 'active' ? 'Tap to Check Call' : state === 'missed' ? 'Check call overdue' : 'Upcoming check call'}
                </Text>
              </View>
              {slot.active && <Text style={s.timelineAction}>OPEN</Text>}
            </>
          );
          return slot.active
            ? <TouchableOpacity key={slot.key} style={s.timelineRow} onPress={openTimeline} activeOpacity={0.76}>{content}</TouchableOpacity>
            : <View key={slot.key} style={s.timelineRow}>{content}</View>;
        })}
      </View>
    </View>
  );
}

function getShiftDuration(bookedOnAt) {
  const diff = Date.now() - new Date(bookedOnAt).getTime();
  return `${Math.floor(diff/3600000)}h ${Math.floor((diff%3600000)/60000)}m`;
}

const s = StyleSheet.create({
  root:            { flex: 1, backgroundColor: P.bg0 },
  scroll:          { flex: 1 },
  scrollContent:   { paddingHorizontal: SP.px16, paddingTop: SP.px8 },

  offlinePill:     { flexDirection: 'row', alignItems: 'center', gap: SP.px4, backgroundColor: 'rgba(245,158,11,0.15)', borderRadius: BR.full, paddingHorizontal: SP.px8, paddingVertical: SP.px4, borderWidth: 1, borderColor: P.warnBorder },
  offlineDot:      { width: 6, height: 6, borderRadius: 3, backgroundColor: P.warn },
  offlineTxt:      { fontSize: 9, fontWeight: '800', color: P.warn, letterSpacing: 0.8 },

  greeting:        { fontSize: 13, color: P.t3, marginTop: SP.px12 },
  name:            { fontSize: 24, fontWeight: '800', color: P.t1, marginTop: 2, letterSpacing: -0.3 },
  badge:           { fontSize: 12, color: P.t3, marginTop: SP.px4, letterSpacing: 0.3 },

  // Live clock
  clockWrap:       { alignItems: 'center', paddingVertical: SP.px24, position: 'relative' },
  clockGlowRing:   { position: 'absolute', width: 280, height: 140, top: 10 },
  clockGlowInner:  { flex: 1, borderRadius: 140 },
  clock:           { fontSize: 52, fontWeight: '800', color: P.t3, letterSpacing: 2, fontVariant: ['tabular-nums'] },
  clockActive:     { color: P.t1 },
  clockDate:       { fontSize: 13, color: P.t3, marginTop: SP.px4, letterSpacing: 0.5 },
  onShiftBadge:    { flexDirection: 'row', alignItems: 'center', gap: SP.px8, backgroundColor: P.okSubtle, borderRadius: BR.full, paddingHorizontal: SP.px12, paddingVertical: SP.px4, borderWidth: 1, borderColor: P.okBorder, marginTop: SP.px12 },
  onShiftDot:      { width: 7, height: 7, borderRadius: 4, backgroundColor: P.ok },
  onShiftTxt:      { fontSize: 10, fontWeight: '800', color: P.ok, letterSpacing: 1 },

  // Banners
  warnBanner:      { flexDirection: 'row', alignItems: 'center', borderRadius: BR.md, borderWidth: 1, borderColor: P.warnBorder, marginBottom: SP.px12, overflow: 'hidden', paddingVertical: SP.px12 },
  warnStripe:      { width: 4, alignSelf: 'stretch', backgroundColor: P.warn, marginRight: SP.px12 },
  warnTxt:         { color: P.warn, fontSize: 13, fontWeight: '600', flex: 1, paddingRight: SP.px12 },

  antiIdleCard:    { flexDirection: 'row', alignItems: 'center', borderRadius: BR.md, borderWidth: 1, borderColor: P.warnBorder, marginBottom: SP.px12, overflow: 'hidden', padding: SP.px16 },
  antiIdleLeft:    { flex: 1 },
  antiIdleTitle:   { color: P.t1, fontSize: 14, fontWeight: '800' },
  antiIdleSub:     { color: P.t3, fontSize: 12, marginTop: 2 },
  antiIdleGoBtn:   { backgroundColor: P.warn, borderRadius: BR.sm, paddingHorizontal: SP.px16, paddingVertical: SP.px8 },
  antiIdleGoBtnTxt:{ color: P.bg0, fontSize: 12, fontWeight: '800', letterSpacing: 0.5 },

  checkCallBanner: { borderRadius: BR.lg, overflow: 'hidden', marginBottom: SP.px12, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: P.blueBorder, ...SH_TOKENS.blue },
  checkCallPulse:  { width: 4, alignSelf: 'stretch', backgroundColor: P.blueLight },
  checkCallContent:{ flex: 1, padding: SP.px16 },
  checkCallTitle:  { fontSize: 12, fontWeight: '800', color: P.gold, letterSpacing: 1.5 },
  checkCallSub:    { fontSize: 13, color: P.t1, marginTop: SP.px4 },
  checkCallArrow:  { paddingHorizontal: SP.px16 },
  checkCallArrowTxt:{ fontSize: 22, color: P.blueLight, fontWeight: '300' },

  // Shift status
  shiftCard:       { borderRadius: BR.lg, borderWidth: 1, borderColor: P.b2, marginBottom: SP.px12, overflow: 'hidden', ...SH_TOKENS.sm },
  shiftCardInner:  { padding: SP.px16, flexDirection: 'row', gap: SP.px24 },
  shiftRow:        { flexDirection: 'row', alignItems: 'flex-start', gap: SP.px12 },
  shiftAccent:     { width: 3, height: '100%', borderRadius: 2, marginTop: 2 },
  shiftLabel:      { fontSize: 9, fontWeight: '800', color: P.t3, letterSpacing: 1, textTransform: 'uppercase' },
  shiftTime:       { fontSize: 16, fontWeight: '700', color: P.t1, marginTop: 2, fontVariant: ['tabular-nums'] },
  punctualityPill: { backgroundColor: P.warnSubtle, borderRadius: BR.xs, paddingHorizontal: SP.px8, paddingVertical: SP.px4, borderWidth: 1, borderColor: P.warnBorder, alignSelf: 'flex-start', marginTop: SP.px8 },
  punctualityTxt:  { color: P.warn, fontSize: 10, fontWeight: '700', letterSpacing: 0.5 },

  offDutyCard:     { borderRadius: BR.lg, borderWidth: 1, borderColor: P.b1, marginBottom: SP.px12, overflow: 'hidden', padding: SP.px16, alignItems: 'center' },
  offDutyLabel:    { fontSize: 11, fontWeight: '800', color: P.t3, letterSpacing: 1.5 },
  offDutyTime:     { fontSize: 14, color: P.t2, marginTop: SP.px4 },

  // Stats
  timelineCard:    { marginBottom: SP.px16, padding: SP.px16, borderRadius: BR.lg, borderWidth: 1, borderColor: P.b2, backgroundColor: P.bg1 },
  timelineHeader:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingBottom: SP.px12, borderBottomWidth: 1, borderBottomColor: P.b1 },
  timelineTitle:   { color: P.t2, fontSize: 10, fontWeight: '800', letterSpacing: 1.2 },
  timelineSub:     { color: P.t3, fontSize: 11, marginTop: 4 },
  timelineCount:   { borderRadius: BR.full, paddingHorizontal: SP.px12, paddingVertical: SP.px8, backgroundColor: P.blueSubtle },
  timelineCountText:{ color: P.blue, fontSize: 11, fontWeight: '800', fontVariant: ['tabular-nums'] },
  timelineList:    { paddingTop: SP.px8 },
  timelineRow:     { minHeight: 48, flexDirection: 'row', alignItems: 'center' },
  timelineRail:    { width: 38, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' },
  timelineLine:    { position: 'absolute', top: '50%', bottom: -1, width: 2, backgroundColor: P.b2 },
  timelineLineDone:{ backgroundColor: P.ok },
  timelineNode:    { width: 22, height: 22, alignItems: 'center', justifyContent: 'center', borderRadius: 11, borderWidth: 1.5, zIndex: 1 },
  timelineNodeDone:{ backgroundColor: P.ok, borderColor: P.ok },
  timelineNodeActive:{ width: 24, height: 24, backgroundColor: P.white, borderColor: P.blue, borderWidth: 2 },
  timelineNodeLocked:{ backgroundColor: P.bg3, borderColor: P.b2 },
  timelineNodeMissed:{ backgroundColor: P.dangerSubtle, borderColor: P.danger },
  timelineNodeDot:  { width: 8, height: 8, borderRadius: 4, backgroundColor: P.blue },
  timelineNodeMark: { color: P.white, fontSize: 12, fontWeight: '900' },
  timelineMarkDone:{ color: P.white },
  timelineMarkMissed:{ color: P.danger },
  timelineCopy:    { flex: 1, paddingVertical: SP.px8 },
  timelineHour:    { color: P.t3, fontSize: 12, fontWeight: '800', fontVariant: ['tabular-nums'] },
  timelineHourActive:{ color: P.blue },
  timelineHourDone:{ color: P.okDark },
  timelineHourMissed:{ color: P.danger },
  timelineLabel:   { color: P.t4, fontSize: 11, marginTop: 2 },
  timelineLabelActive:{ color: P.blue, fontWeight: '800' },
  timelineLabelDone:{ color: P.okDark },
  timelineLabelMissed:{ color: P.dangerDark },
  timelineAction:  { color: P.blue, fontSize: 9, fontWeight: '900', letterSpacing: 0.7, paddingHorizontal: SP.px8 },

  // Next up operations card
  nextUpCard:      { borderRadius: BR.lg, borderWidth: 1, borderColor: P.blueBorder, overflow: 'hidden', marginBottom: SP.px16, ...SH_TOKENS.blue, position: 'relative' },
  nextUpAccentLine:{ height: 2.5, backgroundColor: P.blueLight, width: '100%' },
  nextUpContent:   { padding: SP.px16 },
  nextUpHeader:    { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SP.px12 },
  nextUpBadge:     { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: P.blueSubtle, borderRadius: BR.sm, borderWidth: 1, borderColor: P.blueBorder, paddingHorizontal: SP.px8, paddingVertical: 4 },
  nextUpBadgeTxt:  { fontSize: 10, fontWeight: '800', color: P.blueLight, letterSpacing: 0.8 },
  nextUpCountdown: { fontSize: 11, fontWeight: '700', color: P.t3, letterSpacing: 0.3 },
  nextUpGrid:      { flexDirection: 'row', alignItems: 'center' },
  nextUpCol:       { flex: 1 },
  nextUpIconTitle: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
  nextUpLabel:     { fontSize: 10, fontWeight: '700', color: P.t3, letterSpacing: 0.6 },
  nextUpValue:     { fontSize: 18, fontWeight: '800', color: P.t1, fontVariant: ['tabular-nums'] },
  nextUpSub:       { fontSize: 11, color: P.t3, marginTop: 2 },
  nextUpDivider:   { width: 1, height: 36, backgroundColor: P.b2, marginHorizontal: SP.px16 },
  nextUpOffDutyRow:{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SP.px12 },
  viewRosterBtn:   { backgroundColor: P.bg3, borderWidth: 1, borderColor: P.b3, borderRadius: BR.md, paddingHorizontal: SP.px12, paddingVertical: SP.px8 },
  viewRosterBtnTxt:{ color: P.blueLight, fontSize: 12, fontWeight: '700' },

  // Book button
  bookBtn:         { borderRadius: BR.lg, overflow: 'hidden', marginBottom: SP.px16, ...SH_TOKENS.md },
  bookOnBtn:       {},
  bookOffBtn:      {},
  bookBtnGrad:     { paddingVertical: 17, alignItems: 'center', justifyContent: 'center' },
  bookBtnTxt:      { color: P.white, fontSize: 15, fontWeight: '800', letterSpacing: 2 },
  btnDisabled:     { opacity: 0.55 },

  // Recent calls section
  section:         { marginBottom: SP.px24 },
  sectionHeaderRow:{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: SP.px12 },
  sectionTitle:    { fontSize: 10, fontWeight: '800', color: P.t3, letterSpacing: 1.5, textTransform: 'uppercase' },
  sectionSubBadge: { fontSize: 11, fontWeight: '600', color: P.t4 },
  ccRow:           { flexDirection: 'row', alignItems: 'center', paddingVertical: SP.px12, borderBottomWidth: 1, borderBottomColor: P.b1 },
  ccAccent:        { width: 3, height: 22, borderRadius: 2, marginRight: SP.px12 },
  ccTime:          { fontSize: 13, color: P.t2, width: 56, fontVariant: ['tabular-nums'], fontWeight: '600' },
  ccContent:       { flex: 1, paddingRight: SP.px8 },
  ccStatus:        { fontSize: 13, fontWeight: '600' },
  ccNoteText:      { fontSize: 11, color: P.t3, marginTop: 2, fontStyle: 'italic' },

  // SOS FAB
  sosFabWrap:      { position: 'absolute', bottom: TAB_H + SP.px16, right: SP.px20, ...SH_TOKENS.danger },
  sosFab:          { width: 62, height: 62, borderRadius: 31, overflow: 'hidden', borderWidth: 2, borderColor: 'rgba(255,255,255,0.25)' },
  sosFabGrad:      { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 2 },
  sosFabTxt:       { color: P.white, fontSize: 9, fontWeight: '900', letterSpacing: 1.2 },

  // Fullscreen SOS Takeover
  sosFullscreen:   { flex: 1, backgroundColor: '#5A0B12' },
  sosTakeoverBody: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: SP.px24, paddingVertical: SP.px48 },
  sosHeroBeacon:   { width: 110, height: 110, borderRadius: 55, borderWidth: 2, borderColor: '#FF2D55', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', marginBottom: SP.px24, ...SH_TOKENS.danger },
  sosTakeoverTitle:{ ...FONT.h1, color: '#FFFFFF', textAlign: 'center', letterSpacing: 2, fontSize: 26 },
  sosTakeoverSubtitle:{ fontSize: 12, fontWeight: '800', color: '#FECDD3', letterSpacing: 1.5, marginTop: 4, marginBottom: SP.px20 },
  sosTelemetryCard:{ width: '100%', backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: BR.lg, borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', padding: SP.px16, marginBottom: SP.px20 },
  sosTelemetryRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 5 },
  sosTelemetryKey: { fontSize: 12, fontWeight: '800', color: '#FCA5A5', letterSpacing: 1 },
  sosTelemetryVal: { fontSize: 13, fontWeight: '700', color: '#FFFFFF' },
  sosTakeoverWarning:{ fontSize: 13, color: '#FEE2E2', textAlign: 'center', lineHeight: 20, marginBottom: SP.px24, paddingHorizontal: SP.px12, fontWeight: '500' },
  sosTakeoverCta:  { width: '100%', borderRadius: BR.md, overflow: 'hidden', marginBottom: SP.px12, ...SH_TOKENS.danger },
  sosTakeoverCtaGrad:{ paddingVertical: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 },
  sosTakeoverCtaTxt:{ color: '#FFFFFF', fontSize: 15, fontWeight: '800', letterSpacing: 1 },
  sosTakeoverCancelBtn:{ width: '100%', backgroundColor: 'rgba(255,255,255,0.12)', borderRadius: BR.md, paddingVertical: 15, alignItems: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' },
  sosTakeoverCancelTxt:{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' },

  // Reassurance State
  reassuranceBadge:{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(34,197,94,0.2)', borderRadius: BR.full, borderWidth: 1, borderColor: '#22C55E', paddingHorizontal: SP.px14, paddingVertical: 7, marginBottom: SP.px16 },
  reassuranceDot:  { width: 8, height: 8, borderRadius: 4, backgroundColor: '#4ADE80' },
  reassuranceBadgeTxt:{ fontSize: 12, fontWeight: '800', color: '#4ADE80', letterSpacing: 1 },
  sosSentHeroTitle:{ ...FONT.h1, color: '#FFFFFF', textAlign: 'center', letterSpacing: 1, fontSize: 26, marginBottom: SP.px8 },
  sosSentReassurance:{ fontSize: 14, color: '#FEE2E2', textAlign: 'center', lineHeight: 22, marginBottom: SP.px24, paddingHorizontal: SP.px16, fontWeight: '500' },
  sosGuidanceCard: { width: '100%', backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: BR.lg, borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', padding: SP.px16, marginBottom: SP.px24, gap: SP.px12 },
  sosGuidanceItem: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  sosGuidanceNum:  { width: 26, height: 26, borderRadius: 13, backgroundColor: 'rgba(255,255,255,0.2)', color: '#FCD34D', fontSize: 13, fontWeight: '900', textAlign: 'center', lineHeight: 26, overflow: 'hidden' },
  sosGuidanceTxt:  { fontSize: 14, color: '#FFFFFF', flex: 1, fontWeight: '600' },
  sosSentResolveBtn:{ width: '100%', borderRadius: BR.md, overflow: 'hidden', ...SH_TOKENS.ok },
  sosSentResolveGrad:{ paddingVertical: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 },
  sosSentResolveTxt:{ color: '#FFFFFF', fontSize: 15, fontWeight: '800', letterSpacing: 1 },

  // Sheet (book-off)
  sheetOverlay:    { flex: 1, backgroundColor: P.overlay, justifyContent: 'center', alignItems: 'center', padding: SP.px20 },
  sheet:           { width: '100%', maxWidth: 420, backgroundColor: P.white, borderRadius: BR.xxl, padding: SP.px24, borderWidth: 1, borderColor: P.b2, overflow: 'hidden', ...SH_TOKENS.lg },
  sheetHandle:     { width: 40, height: 4, backgroundColor: P.b3, borderRadius: 2, alignSelf: 'center', marginBottom: SP.px20 },
  sheetTitle:      { fontSize: 20, fontWeight: '800', color: P.t1, marginBottom: SP.px8 },
  sheetSub:        { fontSize: 14, color: P.t3, marginBottom: SP.px24 },
  sheetConfirmBtn: { borderRadius: BR.md, overflow: 'hidden', marginBottom: SP.px12, ...SH_TOKENS.danger },
  sheetBtnGrad:    { paddingVertical: 15, alignItems: 'center' },
  sheetBtnTxt:     { color: P.white, fontSize: 14, fontWeight: '800', letterSpacing: 1.5 },
  sheetCancelBtn:  { backgroundColor: P.bg3, borderRadius: BR.md, paddingVertical: 13, alignItems: 'center', borderWidth: 1, borderColor: P.b2 },
  sheetCancelTxt:  { color: P.t2, fontSize: 14 },
});
