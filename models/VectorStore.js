import mongoose from 'mongoose';

const VectorStoreSchema = new mongoose.Schema({}, { strict: false });

const VectorStore = mongoose.model('VectorStore', VectorStoreSchema, 'vectorstores');

export default VectorStore;
