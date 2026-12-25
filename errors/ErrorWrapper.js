import { ErrorHandler } from "./ErrorHandler.js";
import { captureError, logger } from "../utils/logger.js";

const ErrorWrapper = (cb) => {
    return async function (req, res, next) {
        try {
            await cb(req, res, next);
        } catch (error) {
            const statusCode = error.statusCode || 500;
            const context = {
                scope: "http",
                method: req.method,
                path: req.originalUrl?.split("?")[0],
                statusCode,
            };
            if (statusCode >= 500) {
                captureError(error, context);
            } else {
                // Expected client errors (auth, validation) stay out of error tracking.
                logger.warn("request_rejected", { ...context, message: error.message });
            }

            res
                .status(statusCode)
                .json({
                    success: error.success || false,
                    statusCode,
                    message: error instanceof ErrorHandler ? error.message : "Something went wrong",
                    ...(error.details ? { details: error.details } : {}),
                    requestId: req.id,
                    data: null
                })
        }
    }
}

export default ErrorWrapper;
