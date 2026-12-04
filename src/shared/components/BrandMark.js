import Image from "next/image";

export default function BrandMark({ size, className }) {
  return <Image src="/favicon.svg" alt="" width={size} height={size} className={className} unoptimized />;
}
