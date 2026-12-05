import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { AddedVia, EndReason, LinkStatus, ReviewStatus } from '../modules/staff/staff.constants';

/**
 * Module 20 section 7.4: a help's engagement with one flat (`linkId` in the API): schedule, switches and the flat's review. Not paranoid
 * (ENDED). TIME columns come back as `HH:mm:ss`. The generated `activeUnitKey` (BR-20-16) is not mapped.
 */
export class DomesticHelpUnit extends Model<
  InferAttributes<DomesticHelpUnit>,
  InferCreationAttributes<DomesticHelpUnit>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare domesticHelpId: number;
  declare unitId: number;
  declare status: LinkStatus;
  declare workDaysMask: CreationOptional<number>;
  declare slot1From: string;
  declare slot1To: string;
  declare slot2From: CreationOptional<string | null>;
  declare slot2To: CreationOptional<string | null>;
  declare notifyOnEntry: CreationOptional<boolean>;
  declare notifyOnExit: CreationOptional<boolean>;
  declare absenceAlert: CreationOptional<boolean>;
  declare absenceGraceMinutes: CreationOptional<number | null>;
  declare lastAbsenceAlertDate: CreationOptional<string | null>;
  declare startDate: string;
  declare endDate: CreationOptional<string | null>;
  declare endReason: CreationOptional<EndReason | null>;
  declare addedVia: AddedVia;
  declare addedByUserId: number;
  declare endedByUserId: CreationOptional<number | null>;
  declare ratingStars: CreationOptional<number | null>;
  declare reviewText: CreationOptional<string | null>;
  declare reviewStatus: CreationOptional<ReviewStatus | null>;
  declare reviewedByUserId: CreationOptional<number | null>;
  declare reviewedAt: CreationOptional<Date | null>;
  declare reviewModeratedBy: CreationOptional<number | null>;
  declare reviewModeratedAt: CreationOptional<Date | null>;
  declare reviewModerationNote: CreationOptional<string | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const time = () => ({ type: DataTypes.TIME, allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    const flag = (v: boolean) => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: v });
    DomesticHelpUnit.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        domesticHelpId: fkColumn(false),
        unitId: fkColumn(false),
        status: { type: DataTypes.STRING(18), allowNull: false },
        workDaysMask: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 127 },
        slot1From: { type: DataTypes.TIME, allowNull: false },
        slot1To: { type: DataTypes.TIME, allowNull: false },
        slot2From: time(),
        slot2To: time(),
        notifyOnEntry: flag(true),
        notifyOnExit: flag(false),
        absenceAlert: flag(true),
        absenceGraceMinutes: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        lastAbsenceAlertDate: date(),
        startDate: { type: DataTypes.DATEONLY, allowNull: false },
        endDate: date(),
        endReason: str(20),
        addedVia: { type: DataTypes.STRING(10), allowNull: false },
        addedByUserId: fkColumn(false),
        endedByUserId: fkColumn(true),
        ratingStars: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        reviewText: str(500),
        reviewStatus: str(10),
        reviewedByUserId: fkColumn(true),
        reviewedAt: dateColumn(),
        reviewModeratedBy: fkColumn(true),
        reviewModeratedAt: dateColumn(),
        reviewModerationNote: str(200),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'domestic_help_units' },
    );
  }
}
