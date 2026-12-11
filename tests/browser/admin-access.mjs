import { expect } from '@playwright/test';

const bobId = 'fc0d970d-69d3-4f90-bbed-9654ded69a65';

export async function verifyAccessAdministration({ carol, folder, folderId }) {
  await carol.getByRole('button', { name: 'Каталог и доступ', exact: true }).click();
  await carol.getByRole('button', { name: folder, exact: true }).click();
  const rights = carol.getByRole('region', { name: 'Права на выбранный объект' });
  if (!(await rights.isVisible())) {
    await carol.getByRole('button', { name: /Показать панель прав/u }).click();
  }
  await rights.getByRole('button', { name: 'Добавить назначение' }).click();
  const editor = rights.getByRole('region', { name: 'Новое назначение' });
  await editor.getByLabel('Внешний ID').fill(bobId);
  await editor.getByRole('checkbox', { name: 'Чтение' }).check();
  await editor.getByRole('button', { name: 'Создать назначение' }).click();
  const assignment = rights.getByRole('button', { name: /Bob Observer|fc0d970d/u });
  await expect(assignment).toBeVisible();

  await assignment.click();
  await expect(rights.getByRole('checkbox', { name: 'Чтение' })).toBeChecked();
  await rights.getByRole('checkbox', { name: 'Редактирование' }).check();
  await carol.getByRole('button', { name: /Скрыть панель прав/u }).click();
  await expect(rights).toBeHidden();
  await carol.getByRole('button', { name: /Показать панель прав/u }).click();
  await expect(rights.getByRole('checkbox', { name: 'Редактирование' })).toBeChecked();
  await rights.getByRole('button', { name: 'Сохранить назначение' }).click();
  await expect(rights.getByText('Назначение сохранено.', { exact: true })).toBeVisible();

  await carol.getByLabel('Настройки', { exact: true }).click();
  await carol.getByRole('button', { name: 'Назначения', exact: true }).click();
  const effective = carol.getByRole('region', { name: 'Эффективные права' });
  await effective.getByLabel('Внешний ID пользователя').fill(bobId);
  await effective.locator('select[name=targetId]').selectOption(folderId);
  await effective.getByRole('button', { name: 'Проверить права' }).click();
  await expect(effective.getByText('Чтение', { exact: true }).first()).toBeVisible();
  await expect(effective.getByText('Редактирование', { exact: true }).first()).toBeVisible();
  await carol.getByRole('button', { name: 'Каталог и доступ', exact: true }).click();
  await carol.getByRole('button', { name: folder, exact: true }).click();
  await assignment.click();
  await rights.getByRole('button', { name: 'Отозвать доступ', exact: true }).click();
  await rights.getByRole('button', { name: 'Удалить назначение', exact: true }).click();
  await expect(assignment).toHaveCount(0);
}
