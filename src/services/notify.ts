import { emitAdminEvent } from '../config/socket.js';
import { NOTIFICATION_PERMISSION } from '../constants/permissions.js';
import { Notification, NotificationType } from '../models/Notification.js';

/** Adds to the staff feed. A failure here must never undo the action it reports. */
export function notifyStaff(params: {
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}): void {
  void Notification.create({ ...params, audience: 'staff' })
    .then(() =>
      emitAdminEvent('notification:created', { type: params.type }, NOTIFICATION_PERMISSION[params.type]),
    )
    .catch((err) => {
      console.error('Failed to create notification:', err);
    });
}
