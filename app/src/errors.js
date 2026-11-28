export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = extra.field;
    this.row = extra.row;
    this.details = extra.details;
  }
}

export class RenderError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.details = extra.details;
  }
}

export class CancelledError extends Error {
  constructor(message = 'Cancelled') {
    super(message);
    this.code = 'CANCELLED';
  }
}
