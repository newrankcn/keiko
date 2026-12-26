import { describe, expect, it } from 'vitest'
import {
  isAllowedGatewayNavigation,
  isAllowedShellNavigation,
  isAuthorizedIpcSender,
  isSafeExternalUrl,
} from '../src/main/navigation-guard.js'

describe('Desktop navigation & IPC sender guards', () => {
  const gatewayOrigin = 'http://127.0.0.1:16369'
  const shellUrl = 'file:///Applications/Keiko.app/Contents/Resources/app.asar/out/renderer/index.html'

  it('only allows exact loopback HTTP gateway origin for main navigation', () => {
    expect(isAllowedGatewayNavigation('http://127.0.0.1:16369/', gatewayOrigin)).toBe(true)
    expect(isAllowedGatewayNavigation('http://127.0.0.1:16369/sessions/s1#section', gatewayOrigin)).toBe(true)
    expect(isAllowedGatewayNavigation('http://127.0.0.1:16370/', gatewayOrigin)).toBe(false)
    expect(isAllowedGatewayNavigation('https://127.0.0.1:16369/', gatewayOrigin)).toBe(false)
    expect(isAllowedGatewayNavigation('https://example.com/', gatewayOrigin)).toBe(false)
    expect(isAllowedGatewayNavigation('http://127.0.0.1:16369/', null)).toBe(false)
  })

  it('matches bundled shell page ignoring query and hash', () => {
    expect(isAllowedShellNavigation(`${shellUrl}#error`, shellUrl)).toBe(true)
    expect(isAllowedShellNavigation('file:///etc/passwd', shellUrl)).toBe(false)
  })

  it('only allows http and https protocols for external browser launches', () => {
    expect(isSafeExternalUrl('https://github.com/newrankcn/keiko')).toBe(true)
    expect(isSafeExternalUrl('http://localhost:3000')).toBe(true)
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalUrl('data:text/html,hi')).toBe(false)
  })

  it('enforces senderFrame authorization per channel scope', () => {
    expect(
      isAuthorizedIpcSender('http://127.0.0.1:16369/settings', gatewayOrigin, shellUrl, { allowGateway: true, allowShell: false }),
    ).toBe(true)
    expect(
      isAuthorizedIpcSender('http://127.0.0.1:16369/settings', gatewayOrigin, shellUrl, { allowGateway: false, allowShell: true }),
    ).toBe(false)
    expect(
      isAuthorizedIpcSender(shellUrl, gatewayOrigin, shellUrl, { allowGateway: false, allowShell: true }),
    ).toBe(true)
    expect(
      isAuthorizedIpcSender('https://evil.example.com/', gatewayOrigin, shellUrl, { allowGateway: true, allowShell: true }),
    ).toBe(false)
  })
})
