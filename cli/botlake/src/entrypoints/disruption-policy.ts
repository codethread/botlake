/** The operator can accept an absent home, but never an address mismatch. */
export function servingHomeRefusal(input: {
  readonly selectedHome: string;
  readonly servingHome: string | undefined;
  readonly allowDefaultHome: boolean;
}): string | undefined {
  const { selectedHome, servingHome, allowDefaultHome } = input;
  if (servingHome === undefined) {
    return allowDefaultHome
      ? undefined
      : "Refusing to stop or restart: the supervisor predates the home check and did not report its home. " +
          "An operator who has verified the target can pass --allow-default-home.";
  }
  if (servingHome !== selectedHome) {
    return `Refusing to stop or restart: BL_HOME selects ${selectedHome}, but the supervisor reports ${servingHome}.`;
  }
  return undefined;
}

/** After the address check, protect the account default from a managed run without an override. */
export function managedDefaultRefusal(
  servingHome: string,
  protectedHome: string | undefined,
): string | undefined {
  return servingHome === protectedHome
    ? "Refusing to stop or restart against the default supervisor home from a managed agent run. " +
        "Set BL_HOME to a separate supervisor home; only an operator should use --allow-default-home."
    : undefined;
}
