/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type UserDocument = User & Document;

@Schema({ timestamps: true })
export class User {


 @Prop()
  name: string;

  @Prop({ required: true, unique: true })
  email: string;

  @Prop({ required: false})
  providerId: string;
  
  @Prop({ required: false  })
  authProvider: string;

  @Prop()
  phone: string;

  @Prop()
  address: string;


  @Prop()
  password: string;

  @Prop()
  otp: string;
  
   @Prop()
   otpExpiresAt: Date;

   // Wrong-code counter for the current OTP — reset whenever a new OTP is
   // issued. Once it hits the limit the code is burned (see AuthService).
   @Prop({ default: 0 })
   otpAttempts: number;

  @Prop({ default: false })
  isVerified: boolean;


  @Prop({ default: null })
  profileImage: string;


  @Prop({required: false })
  fcmToken: string;

  // Optional school / institute details for invoices (buyers only). See users/institute.util.ts.
  @Prop({ type: Object, default: null })
  institute: { name: string; city: string; contactPerson: string; ntn: string } | null;

  @Prop({required: false , default: "active" })
  status: string;

    @Prop({required: true})
  role: string;


    @Prop({default: false })
    isDelete: boolean ;

    // One Stripe Customer object per platform user, shared across every seller's
    // subscription plan they subscribe to (a buyer should never get a second
    // Stripe Customer just because they joined a second store's plan).
    @Prop({ type: String, default: null, index: true })
    stripeCustomerId: string | null;

    // Explicit buyer currency choice (see UpdateProfileDto.currencyPreference)
    // — null means "not yet chosen", in which case CheckoutService falls
    // back to a guest-style cookie/location-based default rather than
    // forcing one. Once set here, it's the cross-device source of truth and
    // is never silently overridden by IP/locale detection again.
    @Prop({ type: String, default: null })
    currencyPreference: string | null;

    // DISPLAY-ONLY currency (any ISO code, e.g. AED) chosen in the navbar, and the country detected
    // at signup/login. Charging never reads these: checkout/cart use currencyPreference (USD|PKR).
    @Prop({ type: String, default: null })
    displayCurrency: string | null;

    @Prop({ type: String, default: null })
    detectedCountry: string | null;

    // Bumped whenever this account is suspended/deactivated so any
    // already-issued JWT is invalidated on its next request — see
    // JwtAuthGuard, which rejects a token whose tokenVersion claim doesn't
    // match this current DB value.
    @Prop({ default: 0 })
    tokenVersion: number;

    // Phone/WhatsApp-OTP verification (additive; email stays the login identity). phoneE164 is the verified
    // number in E.164 form and is unique among verified accounts (partial index below).
    @Prop({ type: Boolean, default: false })
    phoneVerified: boolean;

    @Prop({ type: String, default: null })
    phoneE164: string | null;

    @Prop({ type: Date, default: null })
    phoneVerifiedAt: Date | null;

    // Created by guest Cash-on-Delivery checkout (no password, cannot sign in). One per phone number;
    // its email is a placeholder, and the buyer's real email (if given) is kept in guestContactEmail.
    @Prop({ type: Boolean, default: false, index: true })
    isGuest: boolean;

    @Prop({ type: String, default: null })
    guestContactEmail: string | null;
}



export const UserSchema = SchemaFactory.createForClass(User);
UserSchema.index({ phoneE164: 1 }, { unique: true, partialFilterExpression: { phoneVerified: true, phoneE164: { $type: 'string' } } });