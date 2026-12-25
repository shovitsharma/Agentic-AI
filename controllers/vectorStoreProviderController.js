import VectorStoreProvider from "../models/VectorStoreProviders.js";

const getAllVectorStoreProviders = async (req, res) => {
    try {
        const providers = await VectorStoreProvider.find();
        res.json(providers);
    } catch (error) {
        res.status(500).json({ message: 'Failed to fetch providers', error });
    }
};

export { getAllVectorStoreProviders };