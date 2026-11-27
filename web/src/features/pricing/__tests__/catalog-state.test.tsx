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
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { DirectionProvider } from '@/context/direction-provider'
import { api } from '@/lib/api'
import { ROLE } from '@/lib/roles'
import { STATUS_QUERY_KEY } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

import { ModelDetails } from '../components/model-details'
import { Pricing } from '../index'

vi.mock('@visactor/react-vchart', () => ({ VChart: () => null }))

afterEach(() => {
  cleanup()
  useAuthStore.getState().auth.reset()
})

async function renderCatalog(
  path: '/pricing/' | '/pricing/$modelId/',
  url: string
) {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(STATUS_QUERY_KEY, {})
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path,
    component: path === '/pricing/' ? Pricing : ModelDetails,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [url] }),
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <DirectionProvider>
        <RouterProvider router={router} />
      </DirectionProvider>
    </QueryClientProvider>
  )
}

it('offers a retry in Model Square when the catalog initially fails', async () => {
  let failPricing = true
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/pricing' && failPricing) {
      throw new Error('Service unavailable')
    }
    return { data: { success: true, vendors: [], data: [] } }
  })
  await renderCatalog('/pricing/', '/pricing/')

  expect(await screen.findByText('Failed to load models')).toBeVisible()
  failPricing = false
  await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))

  expect(
    await screen.findByRole('heading', { name: 'Model Square' })
  ).toBeVisible()
  expect(screen.queryByText('Failed to load models')).toBeNull()
})

it('loads the site catalog from a standalone model link for a super admin', async () => {
  useAuthStore
    .getState()
    .auth.setUser({ id: 1, username: 'root', role: ROLE.SUPER_ADMIN })
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/pricing/site') throw new Error('Service unavailable')
    return { data: { success: true, vendors: [], data: [] } }
  })
  await renderCatalog('/pricing/$modelId/', '/pricing/site-model/')

  expect(await screen.findByText('Failed to load models')).toBeVisible()
  expect(screen.queryByText('Model not found')).toBeNull()
})
