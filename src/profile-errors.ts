export class ProfileListingError extends Error {
  declare code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProfileListingError";
    this.code = code;
  }
}
