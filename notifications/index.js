// One notify(title, message) for the whole service, fanned out to the configured channels:
//   notifications.channels: ["teams"] (default; needs the teams-webhook-url secret). "macos" is still available but off.
// A channel failing never affects the others or the job.
import { createMacNotifier } from './macos.js';
import { createTeamsNotifier } from './teams.js';

export function createNotifier({ config, secrets, logger, channels = config.notifications?.channels ?? ['teams'] }) {
  const sinks = [];
  if (channels.includes('macos')) sinks.push(createMacNotifier({ logger }));
  if (channels.includes('teams')) {
    const teams = createTeamsNotifier({
      getUrl: async () => ((await secrets.has('teams-webhook-url')) ? secrets.get('teams-webhook-url') : null),
      jiraBaseUrl: config.jira?.baseUrl ?? '',
      logger,
    });
    sinks.push((t, m) => { teams(t, m); });
  }
  const notify = (title, message = '') => {
    for (const s of sinks) {
      try {
        s(title, message);
      } catch (err) {
        logger?.warn('notify.failed', { err });
      }
    }
  };
  notify.channels = channels;
  return notify;
}
