import { Customer, ICustomer } from '../models/Customer.js';
import { RefreshToken } from '../models/RefreshToken.js';
import { Role } from '../models/Role.js';
import { IUser, User } from '../models/User.js';

export async function revokeSessions(userId: string): Promise<void> {
  await RefreshToken.updateMany(
    { user: userId, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } },
  );
}

/**
 * The shopper account behind a customer record. Staff who have shopped in the app also have a
 * customer record; their login is left out so customer tools can't touch staff accounts.
 */
export async function findCustomerLogin(customer: ICustomer): Promise<IUser | null> {
  const role = await Role.findOne({ slug: 'customer' }).select('_id');
  if (!role) return null;
  return User.findOne({ customerProfile: customer._id, role: role._id });
}

export async function setCustomerActive(customer: ICustomer, isActive: boolean): Promise<void> {
  await Customer.updateOne({ _id: customer._id }, { $set: { isActive } });
  const login = await findCustomerLogin(customer);
  if (!login) return;
  await User.updateOne({ _id: login._id }, { $set: { isActive } });
  if (!isActive) await revokeSessions(login._id.toString());
}

/** The shopper's customer record, created on first use and linked to their login. */
export async function ensureCustomerProfile(userId: string, name: string, email: string) {
  const user = await User.findById(userId);
  if (user?.customerProfile) {
    const existing = await Customer.findById(user.customerProfile);
    if (existing) return existing;
  }

  let customer = await Customer.findOne({ email: email.toLowerCase() });
  if (!customer) {
    customer = await Customer.create({ name, email: email.toLowerCase(), isActive: true });
  }
  if (user) {
    user.customerProfile = customer._id;
    await user.save();
  }
  return customer;
}
