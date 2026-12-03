export class NotificationDecider {
  constructor() {}
  seedBaseline() {}
  retainOnly() {}
  gateTransitions(list) { return list.map(transition => ({ transition, verdict: 'deliver' })); }
}
