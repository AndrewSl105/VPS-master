import { z } from "zod";

export const PASSWORD_MIN = 12;

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ message: "Enter a valid email" }));

export const setupSchema = z.object({
  email: emailSchema,
  password: z
    .string()
    .min(PASSWORD_MIN, `At least ${PASSWORD_MIN} characters`)
    .max(256, "At most 256 characters"),
});
export type SetupInput = z.infer<typeof setupSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Required").max(256),
  /** 6-digit TOTP code or a recovery code, when 2FA is on. */
  totp: z.string().trim().max(32).optional(),
});

export const totpCodeSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") });

export const disable2faSchema = z.object({
  password: z.string().min(1, "Required").max(256),
  code: z.string().trim().min(6, "Enter a code").max(32),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Required").max(256),
  newPassword: z.string().min(PASSWORD_MIN, `At least ${PASSWORD_MIN} characters`).max(256),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const sudoSchema = z.object({
  password: z.string().min(1, "Required").max(256),
  code: z.string().trim().max(32).optional(),
});
