import { describe, expect, it } from 'vitest'

import { expandIpv6, isPublicAddress } from './address.js'

describe('公開アドレスの判定', () => {
  it('LAN・予約の IPv4 を断る', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.5', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '198.18.0.1', '192.0.0.1', '224.0.0.1', '255.255.255.255']) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
    for (const ip of ['140.82.112.3', '8.8.8.8', '172.32.0.1', '1.1.1.1']) expect(isPublicAddress(ip), ip).toBe(true)
  })

  it('IPv4 を埋め込んだ IPv6 は中の IPv4 で判定する（16 進の書き方でも）', () => {
    for (const ip of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:c0a8:101', '64:ff9b::a00:1', '64:ff9b::7f00:1', '2002:7f00:1::1', '2002:c0a8:101::']) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
    for (const ip of ['::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '2002:808:808::1']) expect(isPublicAddress(ip), ip).toBe(true)
  })

  it('LAN・予約の IPv6 を断る', () => {
    for (const ip of ['::', '::1', '::7f00:1', 'fd00::1', 'fc12::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1', '2001:db8::1', '2001:0:1::1', '100::1']) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
    for (const ip of ['2606:4700::1111', '2404:6800:4004:80c::200e']) expect(isPublicAddress(ip), ip).toBe(true)
  })

  it('読めない文字列は公開とみなさない', () => {
    for (const s of ['', 'localhost', '1.2.3', '::ffff::1', 'gggg::1']) expect(isPublicAddress(s), s).toBe(false)
  })

  it('URL が書き換えた形でも同じ判定になる', () => {
    const host = new URL('http://[::ffff:127.0.0.1]/').hostname.replace(/^\[|\]$/g, '')
    expect(host).toBe('::ffff:7f00:1')
    expect(isPublicAddress(host)).toBe(false)
  })

  it('IPv6 を 16 バイトに展開する', () => {
    expect(expandIpv6('::1')).toEqual([...Array(15).fill(0), 1])
    expect(expandIpv6('::ffff:1.2.3.4')?.slice(10)).toEqual([0xff, 0xff, 1, 2, 3, 4])
    expect(expandIpv6('1:2:3:4:5:6:7')).toBeNull()
  })
})
