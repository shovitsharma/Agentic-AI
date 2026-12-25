import KnowledgeBase from "../models/KnowledgeBase.js";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import cloudinary from "../config/cloudinary.js";
import { getCached, setCached, deleteCached } from "../config/cached.js";
import VectorStore from "../models/VectorStore.js";

const CACHE_DURATION = {
  LIST: 1800,
  DETAIL: 3600,
};

const getCacheKeys = {
  list: (userId) => `knowledgeBases:${userId}`,
  detail: (userId, kbId) => `knowledgeBase:${userId}:${kbId}`,
};

const getCloudinaryUrl = (publicId, options = {}) => {
  try {
    return cloudinary.url(publicId, {
      resource_type: options.resource_type || "auto",
      flags: options.flags || "attachment",
      ...options,
    });
  } catch (error) {
    throw new ErrorHandler(500, "Failed to generate file URL");
  }
};

const validateObjectId = (id, fieldName = 'ID') => {
  if (!id || !/^[0-9a-fA-F]{24}$/.test(id)) {
    throw new ErrorHandler(400, `Invalid ${fieldName}`);
  }
};

export const createKnowledgeBase = async (req, res, next) => {
  const { name, assistantId } = req.body;
  const files = req.files || req.file;

  if (!req.user || !req.user._id) {
    throw new ErrorHandler(403, 'Authentication required');
  }

  if (!name || !files || files.length === 0) {
    throw new ErrorHandler(400, 'Name and at least one document required');
  }

  const fileArray = Array.isArray(files) ? files : [files];

  if (assistantId) {
    validateObjectId(assistantId, 'Assistant ID');
  }

  const documents = files.map((file) => ({
    filename: file.originalname,
    filepath: file.path || file.filename,
    public_id: file.filename || file.public_id,
    fileSize: file.size || 0,
    fileType: file.mimetype,
  }));

  try {
    const knowledgeBase = await KnowledgeBase.create({
      name: name.trim(),
      documents: fileArray.map((file) => ({
        filename: file.originalname,
        filepath: file.path || file.filename,
        public_id: file.filename || file.public_id,
        fileSize: file.size || 0,
        fileType: file.mimetype,
      })),
      owner: req.user._id,
      assistant: assistantId || '65f9f2fef0474ba05daeb970',
    });

    try {
      await deleteCached(getCacheKeys.list(req.user._id));
    } catch (e) {}

    const documentsWithUrls = knowledgeBase.documents.map((doc) => ({
      ...doc.toObject(),
      downloadUrl: getCloudinaryUrl(doc.public_id),
    }));

    res.status(201).json({
      success: true,
      message: 'Knowledge Base created',
      data: { ...knowledgeBase.toObject(), documents: documentsWithUrls },
    });
  } catch (dbError) {
    if (dbError.code === 11000) {
      throw new ErrorHandler(409, 'Knowledge Base with this name already exists');
    }
    throw new ErrorHandler(500, `Database error: ${dbError.message}`);
  }
};

export const getAllKnowledgeBases = async (req, res, next) => {
  if (!req.user || !req.user._id) {
    throw new ErrorHandler(403, "User authentication required");
  }
  let knowledgeBases;
  try {
    knowledgeBases = await KnowledgeBase.find({ owner: req.user._id })
      .populate("assistant", "name")
      .lean();
  } catch (dbError) {
    throw new ErrorHandler(
      500,
      `Failed to retrieve knowledge bases: ${dbError.message}`
    );
  }

  res.status(200).json({
    success: true,
    count: knowledgeBases.length,
    knowledgeBases,
  });
};

export const getKnowledgeBase = async (req, res, next) => {
  const { id } = req.params;

  // Validate user authentication
  if (!req.user || !req.user._id) {
    throw new ErrorHandler(403, "User authentication required");
  }

  // Validate ID format
  validateObjectId(id, "Knowledge Base ID");

  const cacheKey = getCacheKeys.detail(req.user._id, id);
  let knowledgeBase;

  try {
    // Try cache first; the key is per-user, and ownership is re-checked
    // below so a stale cross-user entry can never be served.
    knowledgeBase = await getCached(cacheKey);
    if (knowledgeBase && String(knowledgeBase.owner) !== String(req.user._id)) {
      knowledgeBase = null;
    }
  } catch (cacheError) {
    console.warn("Cache retrieval failed:", cacheError.message);
    knowledgeBase = null; // Proceed without cache
  }

  // If not in cache, fetch from DB and cache
  if (!knowledgeBase) {
    try {
      knowledgeBase = await KnowledgeBase.findOne({
        _id: id,
        owner: req.user._id,
      })
        .populate("assistant", "name")
        .lean(); // Use lean() for better performance

      if (!knowledgeBase) {
        throw new ErrorHandler(
          404,
          "Knowledge Base not found or you do not have permission to access it"
        );
      }

      // Try to cache the result (don't fail if caching fails)
      try {
        await setCached(cacheKey, knowledgeBase, CACHE_DURATION.DETAIL);
      } catch (cacheError) {
        console.warn("Cache storage failed:", cacheError.message);
      }
    } catch (dbError) {
      if (dbError instanceof ErrorHandler) {
        throw dbError; // Re-throw our custom errors
      }
      throw new ErrorHandler(
        500,
        `Failed to retrieve knowledge base: ${dbError.message}`
      );
    }
  }

  // Generate URLs for documents with error handling
  const documentsWithUrls = knowledgeBase.documents.map((doc) => {
    try {
      return {
        ...doc,
        fileUrl: getCloudinaryUrl(doc.public_id, { resource_type: "raw" }),
      };
    } catch (urlError) {        console.warn('URL generation failed:', urlError.message);
      return {
        ...doc,
        fileUrl: null,
      };
    }
  });

  res.status(200).json({
    success: true,
    knowledgeBase: { ...knowledgeBase, documents: documentsWithUrls },
  });
};

export const deleteKnowledgeBase = async (req, res, next) => {
  const { id } = req.params;

  // Validate user authentication
  if (!req.user || !req.user._id) {
    throw new ErrorHandler(403, "User authentication required");
  }

  // Validate ID format
  validateObjectId(id, "Knowledge Base ID");

  let knowledgeBase;

  try {
    // Find the knowledge base first
    knowledgeBase = await KnowledgeBase.findOne({
      _id: id,
      owner: req.user._id,
    });

    if (!knowledgeBase) {
      throw new ErrorHandler(
        404,
        "Knowledge Base not found or you do not have permission to delete it"
      );
    }
  } catch (dbError) {
    if (dbError instanceof ErrorHandler) {
      throw dbError; // Re-throw our custom errors
    }
    throw new ErrorHandler(
      500,
      `Failed to find knowledge base: ${dbError.message}`
    );
  }

  // Delete files from Cloudinary in parallel (with error handling)
  if (knowledgeBase.documents?.length) {
    const deletionPromises = knowledgeBase.documents.map(async (doc) => {
      try {
        await cloudinary.uploader.destroy(doc.public_id, {
          resource_type: "raw",
        });
      } catch (cloudError) {
        console.error(
          `Error deleting file ${doc.filepath}:`,
          cloudError.message
        );
        // Don't throw error for individual file deletion failures
        // Log the error but continue with the deletion process
      }
    });

    try {
      await Promise.all(deletionPromises);
    } catch (error) {
      console.warn(
        "Some files may not have been deleted from Cloudinary:",
        error.message
      );
      // Continue with database deletion even if some files failed to delete
    }
  }

  try {
    // Delete the knowledge base from database
    const deleteResult = await KnowledgeBase.deleteOne({ _id: id });

    if (deleteResult.deletedCount === 0) {
      throw new ErrorHandler(
        500,
        "Failed to delete knowledge base from database"
      );
    }

    const vectorStoreDelete = await VectorStore.deleteMany({
      knowledgeBase_id: id,
    });
  } catch (dbError) {
    throw new ErrorHandler(500, `Database deletion failed: ${dbError.message}`);
  }

  // Invalidate caches in parallel (handle cache errors gracefully)
  try {
    await Promise.all([
      deleteCached(getCacheKeys.list(req.user._id)),
      deleteCached(getCacheKeys.detail(req.user._id, id)),
    ]);
  } catch (cacheError) {
    console.warn("Cache invalidation failed:", cacheError.message);
    // Don't throw error for cache failures
  }

  res.status(200).json({
    success: true,
    message: "Knowledge Base deleted successfully",
  });
};
