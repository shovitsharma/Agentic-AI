import mongoose from "mongoose";
import { BULK_CALLING_WINDOW } from "../utils/bulkCallingWindow.js";

const outcomeBadgeSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      required: true,
    },
    prompt: {
      type: String,
      required: true,
    },
  },
  { _id: false } 
);

const campaignSchema = new mongoose.Schema(
  {
    campaignName: {
      type: String,
      required: true,
      trim: true,
    },
    inputs: {
      type: [String],
    },
    call_transfer_number:{
      type:String
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    questions: [
      {
        fieldName: {
          type: String,
          required: true,
          trim: true,
        },
        question: {
          type: String,
          required: true,
        },
      },
    ],
    agents: [
      {
        id: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Flow",
          required: true,
        },
        name: {
          type: String,
          required: true,
        },
      },
    ],
    outcome_badges: [outcomeBadgeSchema],
    retry: {
      enabled: { type: Boolean, default: false },
      max_attempts: { type: Number, default: 1, min: 0, max: 10 },
      retry_interval_minutes: { type: Number, default: 30, min: 1 },
    },
    appointment_booking: {
      enabled: { type: Boolean, default: false },
    },
    meeting_confirmation: {
      enabled: { type: Boolean, default: false },
    },
    callback_scheduling: {
      enabled: { type: Boolean, default: false },
    },
    // Compliance proof: launcher confirms contacts opted in. Stored with the
    // campaign so audits can show when consent was confirmed and by whom.
    consent: {
      confirmed: { type: Boolean, default: false },
      confirmedAt: { type: Date },
      confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    },
    // Preferred calling window (metadata only — dialing runs 24/7).
    // Days use JS getDay() numbering (0 = Sunday).
    callingWindow: {
      start: { type: String, trim: true, default: BULK_CALLING_WINDOW.start },
      end: { type: String, trim: true, default: BULK_CALLING_WINDOW.end },
    },
    callingDays: {
      type: [Number],
      default: [0, 1, 2, 3, 4, 5, 6],
    },
    timezone: {
      type: String,
      trim: true,
      default: "Asia/Kolkata",
    },
    // Compliance & hygiene rules.
    // Bulk campaigns always honor DNC; retained for legacy API compatibility.
    skipDnc: { type: Boolean, default: true, immutable: true },
    // Skip numbers this owner's campaigns already dialed in the last N days.
    // 0 = disabled.
    recencyDays: { type: Number, default: 0, min: 0 },
    // Recurring automation. Completed runs re-queue the next pass.
    recurring: {
      mode: {
        type: String,
        enum: ["one-time", "daily", "weekly"],
        default: "one-time",
      },
      // Safety cap so a recurring campaign cannot dial forever.
      maxRuns: { type: Number, default: 10, min: 1, max: 100 },
    },
    // Concurrent call pacing for bulk runs (1-20). Unset = trunk decides.
    concurrencyLimit: { type: Number, min: 1, max: 20 },
    // DLT registration for Indian telemarketing compliance. Optional;
    // stored for audit and surfaced wherever the campaign dials from.
    dltSenderId: { type: String, trim: true, maxlength: 30, default: "" },
    dltTemplateId: { type: String, trim: true, maxlength: 60, default: "" },
  },
  {
    timestamps: true,
  }
);

// Names are unique per owner, not globally: two tenants must both be able to
// run a campaign called "Follow Up".
// NOTE: the legacy global index has to be dropped once on existing databases —
// db.campaigns.dropIndex('campaignName_1') — or it keeps enforcing globally.
campaignSchema.index({ campaignName: 1, owner: 1 }, { unique: true });

const Campaign = mongoose.model("Campaign", campaignSchema);

export default Campaign;
