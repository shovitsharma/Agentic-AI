import mongoose from "mongoose";

// Per-owner holiday blacklist. The dialer never places automated calls on
// these dates. Stored at day precision (UTC midnight); callers compare the
// campaign-timezone calendar day.
const holidaySchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    date: {
      type: Date,
      required: true,
    },
    label: {
      type: String,
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

holidaySchema.index({ owner: 1, date: 1 }, { unique: true });

const Holiday = mongoose.model("Holiday", holidaySchema);

export default Holiday;
