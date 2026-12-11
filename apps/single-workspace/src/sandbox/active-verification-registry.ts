const activeInFlightVerificationIds = new Set<string>();

export const registerActiveVerificationRun = (verificationId: string): void => {
  if (verificationId.length > 0) {
    activeInFlightVerificationIds.add(verificationId);
  }
};

export const unregisterActiveVerificationRun = (
  verificationId: string,
): void => {
  activeInFlightVerificationIds.delete(verificationId);
};

export const isActiveInFlightVerificationRun = (
  verificationId: string,
): boolean => activeInFlightVerificationIds.has(verificationId);
