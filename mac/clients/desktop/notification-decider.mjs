// Empty notification policy: the development copy of clients/desktop. The patcher replaces
// this file with the official decider extracted from the verified 1.3.0 app.asar; releases
// without desktop recipes (1.6.0) ship this copy, so every transition is delivered.
export class NotificationDecider {
  constructor() {}
  seedBaseline() {}
  retainOnly() {}
  gateTransitions(list) { return list.map(transition => ({ transition, verdict: 'deliver' })); }
}
