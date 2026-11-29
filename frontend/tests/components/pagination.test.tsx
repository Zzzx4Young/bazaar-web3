import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RecordPagination } from '@/components/ui/record-pagination'
import en from '../../messages/en.json'
import zhCN from '../../messages/zh-CN.json'

describe('RecordPagination', () => {
  it('has complete labels in both supported locales', () => {
    expect(en.recordPagination).toEqual({
      label: 'Record pages',
      status: '{total} records · Page {page} of {pages}',
      previous: 'Previous page',
      next: 'Next page'
    })
    expect(zhCN.recordPagination).toEqual({
      label: '记录分页',
      status: '共 {total} 条 · 第 {page} / {pages} 页',
      previous: '上一页',
      next: '下一页'
    })
  })

  it('renders page context and emits the next page when hasMore is derived from total', () => {
    const onPageChange = vi.fn()
    render(<RecordPagination page={2} limit={12} total={30} onPageChange={onPageChange} />)

    expect(screen.getByText('共 30 条 · 第 2 / 3 页')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(onPageChange).toHaveBeenCalledWith(3)
  })

  it('disables navigation at both boundaries', () => {
    render(<RecordPagination page={1} limit={12} total={12} onPageChange={() => {}} />)
    expect(screen.getByRole('navigation', { name: '记录分页' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
  })
})
