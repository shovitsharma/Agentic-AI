import Holiday from "../models/Holiday.js";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";

const dayStart = (value) => {
  const d = new Date(value);
  if (Number.isNaN(+d)) return null;
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

export const listHolidays = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const holidays = await Holiday.find({ owner }).sort({ date: 1 }).lean();
  res.json({ success: true, data: { holidays, total: holidays.length } });
});

export const addHoliday = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const date = dayStart(req.body?.date);
  if (!date) throw new ErrorHandler(400, "Invalid date.");
  try {
    const holiday = await Holiday.create({
      owner,
      date,
      label: typeof req.body?.label === 'string' ? req.body.label.slice(0, 120) : undefined,
    });
    res.status(201).json({ success: true, data: holiday });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(200).json({ success: true, message: "Date already excluded.", duplicate: true });
    }
    throw err;
  }
});

export const removeHoliday = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const deleted = await Holiday.findOneAndDelete({ _id: req.params.id, owner });
  if (!deleted) throw new ErrorHandler(404, "Holiday not found.");
  res.json({ success: true, message: "Date removed from exclusions." });
});
