class ErrorHandler extends Error {
    constructor(statusCode=500, message="Something went wrong") {
        super(message);
        this.statusCode = statusCode;
        this.success=false;
    }
}

class ValidationError extends ErrorHandler{
    constructor(message){
        super(400,message);
        this.name="ValidationError";
    }
}

class RateLimitError extends ErrorHandler {
    constructor(message) {
      super(429,message);
      this.name = 'RateLimitError';
    }
}

class NotFoundError extends ErrorHandler {
    constructor(message) {
      super(404, message);
      this.name = 'NotFoundError';
    }
}


class AuthenticationError extends ErrorHandler {
    constructor(message) {
      super(401,message);
      this.name = 'AuthenticationError';
    }
  }
  
  class AuthorizationError extends ErrorHandler {
    constructor(message) {
      super(403,message);
      this.name = 'AuthorizationError';
    }
  }

const errorHandler = (err, req, res, next) => {
    err.statusCode = err.statusCode || 500;
    err.status = err.status || 'error';
  
    if (process.env.NODE_ENV === 'development') {
      res.status(err.statusCode).json({
        status: err.status,
        error: err,
        message: err.message,
        stack: err.stack
      });
    } else {
        if (err.isOperational) {
        res.status(err.statusCode).json({
          status: err.status,
          message: err.message
        });
      } else {
        res.status(500).json({
          status: 'error',
          message: 'Something went wrong, please try again later.'
        });
      }
    }
  };
  

export { 
ErrorHandler,
ValidationError,
RateLimitError,
NotFoundError,
AuthorizationError,
AuthenticationError,
errorHandler
}