import mongoose from 'mongoose';

const SipTrunkSchema = new mongoose.Schema({}, { strict: false });

// Workspace default SIP trunk:
// There are no account-specific trunks; all outbound dials route through
// the workspace default SIP trunk.
const DEFAULT_WORKSPACE_TRUNK_ID = process.env.DEFAULT_SIP_TRUNK_ID || '6ac4a8ead5562d0a331f43ee';

SipTrunkSchema.statics.getSipTrunkIdByEmail = async function (userEmail) {
    try {
        // Resolve the workspace default trunk
        const isOid = mongoose.Types.ObjectId.isValid(DEFAULT_WORKSPACE_TRUNK_ID);
        const defaultTrunk = await this.findOne({
            $or: [
                ...(isOid ? [{ _id: new mongoose.Types.ObjectId(DEFAULT_WORKSPACE_TRUNK_ID) }] : []),
                { sip_trunk_id: String(DEFAULT_WORKSPACE_TRUNK_ID) }
            ],
            retired: { $ne: true }
        }).select('sip_trunk_id name provider').lean();

        if (defaultTrunk?.sip_trunk_id) return defaultTrunk.sip_trunk_id;

        // Fallback: any active trunk in the collection
        const anyActive = await this.findOne({ retired: { $ne: true }, sip_trunk_id: { $exists: true, $ne: '' } })
            .sort({ createdAt: 1 })
            .select('sip_trunk_id name provider')
            .lean();
        if (anyActive?.sip_trunk_id) return anyActive.sip_trunk_id;

        throw new Error('No default workspace SIP trunk found');
    } catch (err) {
        console.error('Error fetching workspace SIP trunk:', err);
        throw err instanceof Error && err.message.startsWith('No default')
            ? err
            : new Error('Failed to retrieve workspace SIP trunk');
    }
};

SipTrunkSchema.statics.isPlivoTrunk = async function (sipTrunkId) {
    if (!sipTrunkId) return false;
    return Boolean(await this.exists({ sip_trunk_id: String(sipTrunkId) }));
};

const SipTrunk = mongoose.model('SipTrunk', SipTrunkSchema, 'sip_trunks');

export default SipTrunk;
