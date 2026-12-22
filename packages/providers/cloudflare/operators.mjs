// Operator tokens are Worker secrets. DEVBOX_ACCESS is the original single token.
// DEVBOX_ACCESS_<NAME> adds one per operator host, so each can be revoked alone.
const NAME = "[A-Z0-9]+(?:_[A-Z0-9]+)*";
export const OPERATOR_NAME = new RegExp("^" + NAME + "$");
export const OPERATOR_BINDING = new RegExp("^DEVBOX_ACCESS(?:_" + NAME + ")?$");
const NAMED_TOKEN = /^[a-f0-9]{64}$/;

export function operatorTokens(env) {
  return Object.entries(env)
    .filter(([name, value]) => typeof value === "string" && value &&
      (name === "DEVBOX_ACCESS" || (OPERATOR_BINDING.test(name) && NAMED_TOKEN.test(value))))
    .map(([, value]) => value);
}

export function operatorAccess(bindings) {
  const names = Object.keys(bindings).filter(name => OPERATOR_BINDING.test(name));
  if (names.length !== 1) throw new Error("The bindings file needs exactly one DEVBOX_ACCESS operator token");
  const [name] = names;
  if (name !== "DEVBOX_ACCESS" && !NAMED_TOKEN.test(bindings[name])) throw new Error(name + " must be a 64-character hex token");
  return bindings[name];
}
