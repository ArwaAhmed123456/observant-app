/**
 * Alert — notifications sent to managers (missed check calls, issues, incomplete patrols).
 * Also drives FCM push notification delivery.
 */
const mongoose = require('mongoose');

const alertSchema = new mongoose.Schema({
  organisationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organisation', required: true, index: true },
  siteId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Site', required: true },
  guardId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

  // Which manager(s) this alert belongs to
  managerIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

  type: {
    type: String,
    enum: [
      'check_call_missed',
      'check_call_issue',
      'patrol_incomplete',
      'patrol_missing_checkpoints',
      'patrol_complete',
      'guard_booked_late',
      'guard_not_arrived',
      'guard_signed_out',
      'guard_not_signed_out',
      'shift_end_reminder',
      'random_prompt_ignored',
      'sos',
      'geofence_warning',
      'account_deletion_request',
    ],
    required: true,
  },

  title:   { type: String, required: true },
  message: { type: String, required: true },
  note:    { type: String, default: null },
  category:{ type: String, default: null },
  photoUrl:{ type: String, default: null },
  photoUrls: { type: [String], default: [] },
  location:{ type: mongoose.Schema.Types.Mixed, default: null },

  // Reference to the source document
  refModel: { type: String, enum: ['CheckCall', 'PatrolSession', 'ShiftSession', 'RandomPromptLog', 'User', 'ShiftRoster'], default: null },
  refId:    { type: mongoose.Schema.Types.ObjectId, default: null },

  // Read tracking per manager
  readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

  // Manager acknowledgement / response (e.g. "Okay, noted")
  acknowledgedBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  acknowledgedAt:   { type: Date, default: null },
  acknowledgedNote: { type: String, default: null },

  // FCM delivery status
  pushSent:  { type: Boolean, default: false },
  pushSentAt:{ type: Date, default: null },
}, { timestamps: true });

alertSchema.index({ organisationId: 1, managerIds: 1, createdAt: -1 });
alertSchema.index({ siteId: 1, createdAt: -1 });

module.exports = mongoose.model('Alert', alertSchema);
