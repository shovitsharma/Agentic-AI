import mongoose from 'mongoose';

const CallLogSchema = new mongoose.Schema({}, { strict: false });

const CallLog = mongoose.model('CallLog', CallLogSchema, 'call_logs');
export default CallLog;
