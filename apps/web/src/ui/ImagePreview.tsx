import { Dialog, DialogContent, DialogTitle, DialogTrigger } from './dialog.js'

interface ImagePreviewProps {
  src: string
  fileName: string
  className: string
  onError?: () => void
}

/** 让消息和草稿缩略图共用放大预览；图片 URL 由调用方管理和释放。 */
export function ImagePreview({ src, fileName, className, onError }: ImagePreviewProps) {
  return <Dialog>
    <DialogTrigger asChild>
      <button type="button" aria-label={`放大查看图片 ${fileName}`} className="block max-w-full cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <img src={src} alt={fileName} onError={onError} className={className} />
      </button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="max-h-[95dvh] max-w-[95vw] overflow-auto">
      <DialogTitle className="break-all pr-6 text-sm">{fileName}</DialogTitle>
      <img src={src} alt={fileName} className="mx-auto max-h-[80dvh] max-w-full object-contain" />
    </DialogContent>
  </Dialog>
}
