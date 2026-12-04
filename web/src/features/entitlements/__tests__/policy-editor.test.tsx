/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import { Entitlements } from '..'
import type { PolicyRecord } from '../api'
import { SubscriptionPlans } from '../components/subscription-plans'
import { blankAllocation } from '../policy'

const initialPolicy: PolicyRecord = {
  version: 7,
  policy: {
    timezone: 'Asia/Taipei',
    organizations: null,
    groups: null,
    users: null,
    user_model_access: null,
    model_families: null,
  },
}

afterEach(() => {
  cleanup()
  useAuthStore.getState().auth.reset()
  vi.restoreAllMocks()
})

it('submits a structured policy by expected version and keeps its draft on a conflict', async () => {
  useAuthStore
    .getState()
    .auth.setUser({ id: 1, username: 'fixture-root', role: ROLE.SUPER_ADMIN })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: initialPolicy },
  })
  const put = vi
    .spyOn(api, 'put')
    .mockRejectedValueOnce({ response: { status: 409 } })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={queryClient}>
      <Entitlements />
    </QueryClientProvider>
  )

  await user.click(await screen.findByRole('tab', { name: 'Model families' }))
  expect(screen.queryByText('Legacy allowances')).not.toBeInTheDocument()
  expect(screen.queryByText('Legacy user model access')).not.toBeInTheDocument()
  expect(screen.queryByText('Add organization')).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Model family ID'), {
    target: { value: 'fast' },
  })
  await user.click(screen.getByRole('button', { name: 'Add model family' }))
  fireEvent.change(screen.getByLabelText('Model family name'), {
    target: { value: 'Fast models' },
  })
  fireEvent.change(screen.getByLabelText('Models'), {
    target: { value: 'model-a' },
  })
  await user.click(screen.getByRole('button', { name: 'Save policy' }))

  await waitFor(() =>
    expect(put).toHaveBeenCalledWith(
      '/api/arca/admin/entitlements',
      {
        expected_version: 7,
        policy: expect.objectContaining({
          organizations: null,
          model_families: {
            fast: { name: 'Fast models', models: ['model-a'] },
          },
        }),
      },
      expect.objectContaining({ singleUseAuthorization: true })
    )
  )
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Your draft is still here'
  )
  expect(screen.getByLabelText('Model family name')).toHaveValue('Fast models')
  expect(screen.getByRole('button', { name: 'Save policy' })).toBeDisabled()
  queryClient.clear()
})

it('creates and duplicates a template, then assigns one plan per user or user group', async () => {
  useAuthStore
    .getState()
    .auth.setUser({ id: 1, username: 'fixture-root', role: ROLE.SUPER_ADMIN })
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/group/') {
      return { data: { success: true, data: ['staff'] } }
    }
    if (url === '/api/channel/models_enabled') {
      return { data: { success: true, data: ['model-a'] } }
    }
    if (url.startsWith('/api/user/search')) {
      return {
        data: {
          success: true,
          data: { items: [{ id: 13, username: 'alex' }] },
        },
      }
    }
    return { data: { success: true, data: initialPolicy } }
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        version: 7,
        saved: { enabled: false },
        proposed: { enabled: false },
      },
    },
  })
  const put = vi
    .spyOn(api, 'put')
    .mockRejectedValueOnce({ response: { status: 409 } })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={queryClient}>
      <Entitlements />
    </QueryClientProvider>
  )

  await user.click(await screen.findByRole('button', { name: 'Use template' }))
  expect(screen.getByLabelText('Daily allowance')).toHaveValue(10)
  fireEvent.change(screen.getByLabelText('Plan name'), {
    target: { value: 'Research' },
  })
  await user.click(screen.getByRole('button', { name: 'Duplicate plan' }))
  expect(screen.getByLabelText('Plan name')).toHaveValue('Research (copy)')
  await user.click(screen.getByRole('tab', { name: 'Assignments' }))
  const directCard = (
    await screen.findByText('User subscriptions')
  ).closest<HTMLElement>('[data-slot=card]')
  const groupsCard = screen
    .getByText('Group subscriptions')
    .closest<HTMLElement>('[data-slot=card]')
  if (!directCard || !groupsCard) throw new Error('Assignment cards missing')
  const direct = within(directCard)
  const groups = within(groupsCard)
  const choose = async (field: HTMLElement, name: string) => {
    await user.click(field)
    await user.click(await screen.findByRole('option', { name }))
  }
  await choose(direct.getByRole('combobox', { name: 'User' }), 'alex · #13')
  await choose(
    direct.getByRole('combobox', { name: 'Assigned subscription' }),
    'Research'
  )
  await choose(
    direct.getByRole('combobox', { name: 'Assigned subscription' }),
    'Research (copy)'
  )
  await choose(groups.getByRole('combobox', { name: 'User group' }), 'staff')
  await choose(
    groups.getByRole('combobox', { name: 'Assigned subscription' }),
    'Research'
  )
  await user.click(
    direct.getByRole('button', { name: 'Preview effective entitlements' })
  )
  expect(await screen.findByText('Proposed policy')).toBeVisible()
  expect(screen.getByLabelText('User ID')).toHaveValue('13')
  expect(post).toHaveBeenCalledWith(
    '/api/arca/admin/entitlements/preview',
    expect.objectContaining({
      user_id: 13,
      config: expect.objectContaining({
        user_subscriptions: { '13': 'plan-2' },
      }),
    }),
    expect.anything()
  )
  await user.click(screen.getByRole('tab', { name: 'Subscription plans' }))
  expect(screen.getByLabelText('Plan name')).toHaveValue('Research (copy)')
  fireEvent.change(screen.getByLabelText('Description'), {
    target: { value: 'Updated' },
  })
  await user.click(
    screen.getByRole('tab', { name: 'Preview effective entitlements' })
  )
  expect(screen.queryByText('Proposed policy')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Save policy' }))
  await waitFor(() =>
    expect(put).toHaveBeenCalledWith(
      '/api/arca/admin/entitlements',
      {
        expected_version: 7,
        policy: expect.objectContaining({
          user_subscriptions: { '13': 'plan-2' },
          group_subscriptions: { staff: 'plan-1' },
          plans: expect.objectContaining({
            'plan-1': expect.objectContaining({ name: 'Research' }),
            'plan-2': expect.objectContaining({ name: 'Research (copy)' }),
          }),
        }),
      },
      expect.anything()
    )
  )
  queryClient.clear()
})

it('shows family names when selecting and editing limits and saves the family ID', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  const familyId = 'f-418df28e-1499-45b2-836e-92255ff9fe04'
  const plan = {
    name: 'Research',
    allocation: blankAllocation(),
    model_access: { mode: 'unrestricted' as const },
  }
  const draft = {
    ...initialPolicy.policy,
    model_families: { [familyId]: { name: 'Research GPT', models: ['gpt'] } },
    plans: { research: plan },
  }
  const view = render(
    <SubscriptionPlans draft={draft} aliases={[]} onChange={onChange} />
  )
  await user.click(screen.getByText('Model and family limits'))
  await user.click(screen.getByRole('combobox', { name: 'Model family' }))
  await user.click(await screen.findByRole('option', { name: 'Research GPT' }))
  await user.click(
    screen.getByRole('button', { name: 'Add model family budget' })
  )
  const plans = onChange.mock.lastCall?.[0]
  expect(plans.research.allocation.families).toEqual({ [familyId]: {} })
  view.rerender(
    <SubscriptionPlans
      draft={{ ...draft, plans }}
      aliases={[]}
      onChange={onChange}
    />
  )
  expect(screen.getByText('Research GPT')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Remove Research GPT' })
  ).toBeEnabled()
  expect(screen.queryByText(familyId)).not.toBeInTheDocument()
})
