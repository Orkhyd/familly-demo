const V4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const V6 = /^[0-9a-f:.]+$/i;

export function isIP(value: string): 0 | 4 | 6 {
  if (V4.test(value)) return 4;
  if (value.includes(":") && V6.test(value)) return 6;
  return 0;
}
