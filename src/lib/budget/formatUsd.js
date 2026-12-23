export function formatUsd(amount, locale, { nano = false } = {}) {
  if (typeof amount !== "string" || !(nano ? /^-?\d+$/ : /^-?\d+(?:\.\d+)?$/).test(amount)) return null;
  let decimal = amount;
  if (nano) {
    const negative = amount.startsWith("-");
    const digits = (negative ? amount.slice(1) : amount).padStart(10, "0");
    decimal = (negative ? "-" : "") + digits.slice(0, -9) + "." + digits.slice(-9);
  }
  const [whole, fraction = ""] = decimal.split(".");
  const significant = fraction.replace(/0+$/, "").padEnd(2, "0");
  const integerFormat = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", currencyDisplay: "code" });
  const digitFormat = new Intl.NumberFormat(locale, { useGrouping: false });
  const base = BigInt(whole);
  // Use the locale's negative affixes even when the absolute value is below one.
  const integer = whole.startsWith("-") && base === 0n ? -0 : base;
  const digits = Array.from(significant, digit => digitFormat.format(Number(digit))).join("");
  return integerFormat.formatToParts(integer).map(part => part.type === "fraction" ? digits : part.value).join("");
}
