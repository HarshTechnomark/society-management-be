import { registerTemplates, type NotifyChannel, type Template } from '../../lib/notify';

/**
 * Notification templates of module 03 (section 10) for the temporary `lib/notify.ts`; module 16 owns them later.
 * Module 16 renders the inbox item and the push of a legacy template from its e-mail subject and text (else the SMS), so a push-only
 * template still returns `mail(title, body)`: an empty render showed the raw template key in the bell.
 */
const t = (channels: NotifyChannel[], render: Template['render']): Template => ({
  channels,
  critical: false,
  render,
});
const mail = (subject: string, text: string) => ({ email: { subject, text } });

registerTemplates({
  'access.invitation': t(['SMS', 'EMAIL'], d => ({
    sms: `${d.inviterName} invited you to ${d.societyName} as ${d.roleName} on SocietyApp. Open ${d.link} (valid till ${d.expiresOn}).`,
    ...mail(
      `You are invited to ${d.societyName}`,
      `${d.inviterName} invited you to ${d.societyName} as ${d.roleName}.\nOpen the invitation: ${d.link}\n${
        d.setupLink ? `Set your password: ${d.setupLink}\n` : ''
      }The invitation is valid until ${d.expiresOn}.`,
    ),
  })),
  'access.platform_invitation': t(['SMS', 'EMAIL'], d => ({
    sms: `${d.inviterName} invited you to the SocietyApp platform team as ${d.roleName}. Open ${d.link} (valid till ${d.expiresOn}).`,
    ...mail(
      'You are invited to the SocietyApp platform team',
      `${d.inviterName} invited you as ${d.roleName}.\nOpen the invitation: ${d.link}\n${
        d.setupLink ? `Set your password: ${d.setupLink}\n` : ''
      }The invitation is valid until ${d.expiresOn}.`,
    ),
  })),
  'access.invitation_accepted': t(['PUSH'], d =>
    mail('Invitation accepted', `${d.inviteeName ?? 'Your invitee'} accepted your invitation and joined.`),
  ),
  'access.invitation_declined': t(['PUSH'], d =>
    mail('Invitation declined', `${d.inviteeName ?? 'Your invitee'} declined your invitation.`),
  ),
  'access.role_changed': t(['EMAIL'], d => ({
    ...mail('Your role changed', `Your role is now ${d.roleName}. Refresh the app to see your new menus.`),
  })),
  'access.role_permissions_changed': t(['EMAIL'], d => ({
    ...mail(
      'A role was changed',
      `The permissions of the role ${d.roleName} were changed. Review them in Settings, Roles.`,
    ),
  })),
  'access.membership_suspended': t(['SMS'], d => ({
    sms: `Your access to ${d.societyName} on SocietyApp was suspended. Contact the committee.`,
  })),
  'access.membership_reactivated': t(['SMS'], d => ({
    sms: `Your access to ${d.societyName} on SocietyApp is active again.`,
  })),
  'access.membership_ended': t(['SMS', 'EMAIL'], d => ({
    sms: `Your access to ${d.societyName ?? 'the society'} on SocietyApp has ended.`,
    ...mail(
      'Your access has ended',
      `Your access to ${d.societyName ?? 'the society'} has ended. Your records stay.`,
    ),
  })),
  'access.grant_added': t(['PUSH'], d =>
    mail(
      'New permission',
      `You can now ${d.permission ? `use: ${d.permission}` : 'do more in the app'}. Refresh to see it.`,
    ),
  ),
  'access.grant_revoked': t(['PUSH'], () =>
    mail('Permission removed', 'An extra permission given to you was removed.'),
  ),
  'access.grant_expiring': t(['PUSH'], d =>
    mail(
      'Permission ends soon',
      d.permission ? `The extra permission ${d.permission} ends soon.` : 'An extra permission ends soon.',
    ),
  ),
  'access.grant_expired': t(['PUSH'], () =>
    mail('Permission ended', 'An extra permission given for a limited time has ended.'),
  ),
  'access.household_permissions_changed': t(['PUSH'], d =>
    mail(
      'Your flat permissions changed',
      `${d.ownerName ?? 'The flat owner'} changed what you can do for the flat.`,
    ),
  ),
});
