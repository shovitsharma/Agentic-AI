import mongoose from "mongoose";

// Internal Do-Not-Call registry. Numbers here are suppressed by every bulk
// campaign with skipDnc enabled — checked at contact import AND immediately
// before each dial. Phones stored E.164.
const dncEntrySchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    reason: {
      type: String,
      trim: true,
    },
    source: {
      type: String,
      enum: ["manual", "bulk", "auto-request"],
      default: "manual",
    },
  },
  {
    timestamps: { createdAt: "addedAt", updatedAt: false },
  }
);

dncEntrySchema.index({ owner: 1, phone: 1 }, { unique: true });

const DncEntry = mongoose.model("DncEntry", dncEntrySchema);

export default DncEntry;
