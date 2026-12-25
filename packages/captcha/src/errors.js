/** A solver answered with an error. */
export class CaptchaError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "CaptchaError";
    this.status = status;
  }
}
