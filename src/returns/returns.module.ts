import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ReturnsService } from './returns.service';
import { ReturnsController } from './returns.controller';
import { TransactionsModule } from '../transactions/transactions.module';

@Module({
  imports: [DatabaseModule, TransactionsModule],
  controllers: [ReturnsController],
  providers: [ReturnsService],
})
export class ReturnsModule {}
