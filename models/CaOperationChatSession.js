import mongoose from 'mongoose';

const chatMessageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'assistant', 'system'], required: true },
    content: { type: String, trim: true, maxlength: 8000, default: '' },
    type: {
      type: String,
      enum: ['text', 'plan_proposal', 'operation_status', 'operation_history', 'action_confirm'],
      default: 'text',
    },
    metadata: { type: mongoose.Schema.Types.Mixed, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const caOperationChatSessionSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null, index: true },
    title: { type: String, trim: true, maxlength: 160, default: 'Operations Chat' },
    messages: { type: [chatMessageSchema], default: [] },
    // What the conversation has resolved so far (the client / operation being discussed), for "that one" follow-ups.
    context: { type: mongoose.Schema.Types.Mixed, default: null },
    activeOperationId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaOperation', default: null },
    status: { type: String, enum: ['active', 'archived', 'deleted'], default: 'active', index: true },
    lastMessageAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

caOperationChatSessionSchema.index({ owner: 1, clientId: 1, updatedAt: -1 });
caOperationChatSessionSchema.index({ owner: 1, status: 1 });

export default mongoose.model('CaOperationChatSession', caOperationChatSessionSchema);
