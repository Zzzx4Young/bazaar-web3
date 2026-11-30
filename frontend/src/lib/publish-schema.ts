import { z } from 'zod'
import { marketplaceCategories } from './categories'
import { listingTextPolicy } from './listing-policy'
import { validTestnetPrice } from './testnet-price'

export function createPublishSchema(locale = 'zh-CN') {
  const isEn = locale === 'en'
  return z
    .object({
      title: z
        .string()
        .min(3, isEn ? 'Title must be at least 3 characters' : '标题至少 3 个字符')
        .refine(
          (value) => [...value].length <= listingTextPolicy.titleMaxLength,
          isEn
            ? `Title must be at most ${listingTextPolicy.titleMaxLength} characters`
            : `标题最长 ${listingTextPolicy.titleMaxLength} 字符`
        ),
      description: z
        .string()
        .min(10, isEn ? 'Description must be at least 10 characters' : '描述至少 10 个字符')
        .refine(
          (value) => [...value].length <= listingTextPolicy.descriptionMaxLength,
          isEn
            ? `Description must be at most ${listingTextPolicy.descriptionMaxLength} characters`
            : `描述最长 ${listingTextPolicy.descriptionMaxLength} 字符`
        ),
      category: z.enum(['physical', 'digital']),
      saleMode: z.enum(['one_off', 'repeatable']),
      primaryCategory: z.enum([
        'electronics',
        'digital_assets',
        'software_source',
        'game_items',
        'secondhand_fashion'
      ]),
      priceAmount: z
        .string()
        .trim()
        .regex(
          /^(?:0|[1-9]\d*)(?:\.\d+)?$/,
          isEn ? 'Enter a positive decimal number' : '请输入不使用指数格式的正数'
        )
        .refine((value) => /[1-9]/.test(value), isEn ? 'Price must be greater than 0' : '价格必须大于 0'),
      priceCurrency: z
        .string()
        .regex(/^[A-Z]{2,5}$/, isEn ? 'Select a valid currency' : '请选择有效币种'),
      testnetPriceAmount: z.string().optional(),
      licenseDescription: z.string().optional(),
      contentVersion: z.string().optional()
    })
    .superRefine((data, ctx) => {
      const issue = (path: string, message: string) =>
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message })
      if (
        data.testnetPriceAmount &&
        (!validTestnetPrice(data.testnetPriceAmount) ||
          data.category !== 'digital' ||
          data.saleMode !== 'one_off')
      )
        issue('testnetPriceAmount', 'testnetPriceInvalid')
      if (
        marketplaceCategories.find((category) => category.id === data.primaryCategory)
          ?.itemCategory !== data.category
      ) {
        issue(
          'primaryCategory',
          isEn ? 'Select a category matching the listing type' : '请选择与商品类型匹配的分类'
        )
      }
      if (data.category === 'digital') {
        if (!data.licenseDescription || data.licenseDescription.trim().length < 3)
          issue(
            'licenseDescription',
            isEn ? 'Enter a license description (at least 3 characters)' : '请填写授权说明（至少 3 个字符）'
          )
        if (!data.contentVersion || data.contentVersion.trim().length < 1)
          issue('contentVersion', isEn ? 'Enter a content version' : '请填写内容版本')
        if (
          [...(data.licenseDescription ?? '')].length > listingTextPolicy.licenseDescriptionMaxLength
        )
          issue(
            'licenseDescription',
            isEn
              ? `License description must be at most ${listingTextPolicy.licenseDescriptionMaxLength} characters`
              : `授权说明最长 ${listingTextPolicy.licenseDescriptionMaxLength} 字符`
          )
        if ([...(data.contentVersion ?? '')].length > listingTextPolicy.contentVersionMaxLength)
          issue(
            'contentVersion',
            isEn
              ? `Content version must be at most ${listingTextPolicy.contentVersionMaxLength} characters`
              : `内容版本最长 ${listingTextPolicy.contentVersionMaxLength} 字符`
          )
      }
      if (data.category === 'physical' && data.saleMode !== 'one_off')
        issue(
          'saleMode',
          isEn ? 'Physical listings can only be sold as one-off items' : '实物商品只能按单件销售'
        )
    })
}

export const publishSchema = createPublishSchema('zh-CN')
