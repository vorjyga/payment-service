import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import { IsEmail, IsString, Length, MaxLength } from 'class-validator';
import { AuthService, Session } from './auth.service';
import { AuthGuard, CurrentSession } from './guard';

class CredentialsDto {
  @ApiProperty({ example: 'alice@example.com' }) @IsEmail() @MaxLength(254) email!: string;
  @ApiProperty({ minLength: 8, example: 'local-demo-123' })
  @IsString()
  @Length(8, 128)
  password!: string;
}
class RefreshDto {
  @ApiProperty() @IsString() @Length(1, 4096) refreshToken!: string;
}
class Tokens extends RefreshDto {
  @ApiProperty() userId!: string;
  @ApiProperty() accessToken!: string;
}
@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}
  @Post('register')
  @ApiCreatedResponse({ type: Tokens })
  register(@Body() body: CredentialsDto) {
    return this.auth.register(body);
  }
  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ type: Tokens })
  login(@Body() body: CredentialsDto) {
    return this.auth.login(body);
  }
  @Post('refresh')
  @HttpCode(200)
  @ApiOkResponse({ type: Tokens })
  refresh(@Body() body: RefreshDto) {
    return this.auth.refresh(body.refreshToken);
  }
  @Post('logout')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  logout(@CurrentSession() session: Session) {
    return this.auth.logout(session);
  }
}
