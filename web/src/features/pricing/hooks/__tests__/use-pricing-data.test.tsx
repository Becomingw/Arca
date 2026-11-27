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
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { ROLE } from '@/lib/roles'
import { useAuthStore, type AuthUser } from '@/stores/auth-store'

import { usePricingData } from '../use-pricing-data'

const member = { id: 3, username: 'member', role: ROLE.USER, group: 'default' }
const root = {
  id: 1,
  username: 'root',
  role: ROLE.SUPER_ADMIN,
  group: 'default',
}
let client: QueryClient

function wrapper({ children }: PropsWithChildren) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/status') return { data: { success: true, data: {} } }
    const group = useAuthStore.getState().auth.user?.group || 'public'
    const name = url === '/api/pricing/site' ? 'site-model' : `${group}-model`
    return {
      data: { success: true, vendors: [], data: [{ model_name: name }] },
    }
  })
})

afterEach(() => {
  cleanup()
  client.clear()
  useAuthStore.getState().auth.reset()
  vi.restoreAllMocks()
})

it('loads separate site and viewer catalogs for a super admin', async () => {
  useAuthStore.getState().auth.setUser(root)
  const { result } = renderHook(
    () => ({
      square: usePricingData(true, 'model-square'),
      viewer: usePricingData(),
    }),
    { wrapper }
  )

  await waitFor(() => {
    expect(
      result.current.square.models.map((model) => model.model_name)
    ).toEqual(['site-model'])
    expect(
      result.current.viewer.models.map((model) => model.model_name)
    ).toEqual(['default-model'])
  })
})

it.each<[string, AuthUser | null, string]>([
  ['a guest', null, 'public-model'],
  ['a member', member, 'default-model'],
  ['an admin', { ...member, role: ROLE.ADMIN }, 'default-model'],
])('uses the viewer catalog for %s', async (_name, user, modelName) => {
  useAuthStore.getState().auth.setUser(user)
  const { result } = renderHook(() => usePricingData(true, 'model-square'), {
    wrapper,
  })

  await waitFor(() =>
    expect(result.current.models.map((model) => model.model_name)).toEqual([
      modelName,
    ])
  )
})

it('reloads the viewer catalog when the group changes in the same session', async () => {
  useAuthStore.getState().auth.setUser(member)
  const { result } = renderHook(() => usePricingData(true, 'model-square'), {
    wrapper,
  })
  await waitFor(() =>
    expect(result.current.models.map((model) => model.model_name)).toEqual([
      'default-model',
    ])
  )

  act(() =>
    useAuthStore.getState().auth.setUser({ ...member, group: 'research' })
  )

  await waitFor(() =>
    expect(result.current.models.map((model) => model.model_name)).toEqual([
      'research-model',
    ])
  )
})
