import { getCustomerCategories } from '@/lib/passes';
import { CustomerCategoriesManager } from './customer-categories-manager';

export const metadata = { title: 'Customer categories · QR Parking Admin' };

/** PASS-1: the pass customer categories. Written new, in the pattern of settings/categories. */
export default async function CustomerCategoriesPage() {
  const categories = await getCustomerCategories();
  if (!categories.ok) return <p className="rounded-md bg-bad-wash px-3 py-2 text-sm text-bad">{categories.message}</p>;
  return <CustomerCategoriesManager categories={categories.data} />;
}
