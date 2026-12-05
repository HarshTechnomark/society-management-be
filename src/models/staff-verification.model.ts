import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type {
  IdDocumentType,
  PersonType,
  RecordStatus,
  SubmittedVia,
  VerificationType,
} from '../modules/staff/staff.constants';

/**
 * Module 20 section 7.6: a police verification or other paper of a staff member or help. Not paranoid; a replaced record stays with
 * `isCurrent = false` (BR-20-45). Only the last 4 characters of an ID number are kept (`idLast4`, BR-20-48). The generated
 * `currentStaffKey` / `currentHelpKey` are not mapped.
 */
export class StaffVerification extends Model<
  InferAttributes<StaffVerification>,
  InferCreationAttributes<StaffVerification>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare personType: PersonType;
  declare staffId: CreationOptional<number | null>;
  declare domesticHelpId: CreationOptional<number | null>;
  declare verificationType: VerificationType;
  declare idDocumentType: CreationOptional<IdDocumentType | null>;
  declare idLast4: CreationOptional<string | null>;
  declare title: CreationOptional<string | null>;
  declare status: RecordStatus;
  declare policeStation: CreationOptional<string | null>;
  declare referenceNo: CreationOptional<string | null>;
  declare submittedOn: string;
  declare verifiedOn: CreationOptional<string | null>;
  declare expiresOn: CreationOptional<string | null>;
  declare documentFileId: CreationOptional<number | null>;
  declare backFileId: CreationOptional<number | null>;
  declare rejectionReason: CreationOptional<string | null>;
  declare verifiedBy: CreationOptional<number | null>;
  declare submittedVia: CreationOptional<SubmittedVia>;
  declare isCurrent: CreationOptional<boolean>;
  declare lastReminderDays: CreationOptional<number | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    StaffVerification.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        personType: { type: DataTypes.STRING(6), allowNull: false },
        staffId: fkColumn(true),
        domesticHelpId: fkColumn(true),
        verificationType: { type: DataTypes.STRING(16), allowNull: false },
        idDocumentType: str(16),
        idLast4: { type: DataTypes.CHAR(4), allowNull: true, defaultValue: null },
        title: str(80),
        status: { type: DataTypes.STRING(10), allowNull: false },
        policeStation: str(120),
        referenceNo: str(60),
        submittedOn: { type: DataTypes.DATEONLY, allowNull: false },
        verifiedOn: date(),
        expiresOn: date(),
        documentFileId: fkColumn(true),
        backFileId: fkColumn(true),
        rejectionReason: str(300),
        verifiedBy: fkColumn(true),
        submittedVia: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ADMIN' },
        isCurrent: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        lastReminderDays: { type: DataTypes.SMALLINT, allowNull: true, defaultValue: null },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'staff_verifications' },
    );
  }
}
