import { expect } from '@playwright/test';

const bobId = 'fc0d970d-69d3-4f90-bbed-9654ded69a65';

export async function verifyAccessAdministration({ carol, folderId }) {
  await carol.getByRole('button', { name: 'Назначения', exact: true }).click();
  await carol.getByRole('button', { name: 'Добавить назначение' }).click();
  const editor = carol.getByRole('region', { name: 'Новое назначение' });
  await editor.getByLabel('Внешний ID').fill(bobId);
  await editor.locator('select[name=targetId]').selectOption(folderId);
  await editor.getByRole('checkbox', { name: 'Чтение' }).check();
  await editor.getByRole('button', { name: 'Создать назначение' }).click();
  const row = carol.getByRole('row').filter({ hasText: bobId });
  await expect(row.getByRole('cell', { name: 'Чтение', exact: true })).toBeVisible();

  await row.getByRole('button', { name: 'Изменить' }).click();
  const update = carol.getByRole('region', { name: 'Редактирование назначения' });
  await update.getByRole('checkbox', { name: 'Редактирование' }).check();
  await update.getByRole('button', { name: 'Сохранить назначение' }).click();
  await expect(
    row.getByRole('cell', { name: 'Чтение, Редактирование', exact: true }),
  ).toBeVisible();

  const effective = carol.getByRole('region', { name: 'Эффективные права' });
  await effective.getByLabel('Внешний ID пользователя').fill(bobId);
  await effective.locator('select[name=targetId]').selectOption(folderId);
  await effective.getByRole('button', { name: 'Проверить права' }).click();
  await expect(effective.getByText('Чтение', { exact: true }).first()).toBeVisible();
  await expect(effective.getByText('Редактирование', { exact: true }).first()).toBeVisible();
  await row.getByRole('button', { name: 'Удалить', exact: true }).click();
  await carol.getByRole('button', { name: 'Удалить назначение', exact: true }).click();
  await expect(row).toHaveCount(0);
}
