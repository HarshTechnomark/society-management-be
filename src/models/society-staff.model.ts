import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type {
  EmployerType,
  ExitReason,
  Gender,
  LoginRoleKey,
  StaffCategory,
  StaffStatus,
  VerificationStatus,
} from '../modules/staff/staff.constants';

/**
 * Module 20 section 7.1: a person employed by the society or supplied by an agency. Paranoid (`deletedAt`). TIME columns come back as
 * `HH:mm:ss` strings, DATE columns as `YYYY-MM-DD`. `passcodeEnc` is AES-256-GCM (iv + tag + ciphertext, BR-20-21). The generated keys
 * (`mobileActiveKey`, `codeActiveKey`, `passcodeActiveKey`, `userActiveKey`) are not mapped.
 */
export class SocietyStaff extends Model<
  InferAttributes<SocietyStaff>,
  InferCreationAttributes<SocietyStaff>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare employeeCode: CreationOptional<string | null>;
  declare name: string;
  declare mobile: string;
  declare gender: CreationOptional<Gender | null>;
  declare dateOfBirth: CreationOptional<string | null>;
  declare photoFileId: CreationOptional<number | null>;
  declare category: StaffCategory;
  declare designation: CreationOptional<string | null>;
  declare employerType: CreationOptional<EmployerType>;
  declare vendorId: CreationOptional<number | null>;
  declare agencyStaffRef: CreationOptional<string | null>;
  declare joiningDate: string;
  declare exitDate: CreationOptional<string | null>;
  declare exitReason: CreationOptional<ExitReason | null>;
  declare status: CreationOptional<StaffStatus>;
  declare statusReason: CreationOptional<string | null>;
  declare defaultShiftName: CreationOptional<string | null>;
  declare defaultShiftStart: CreationOptional<string | null>;
  declare defaultShiftEnd: CreationOptional<string | null>;
  declare weeklyOffMask: CreationOptional<number>;
  declare verificationStatus: CreationOptional<VerificationStatus>;
  declare userId: CreationOptional<number | null>;
  declare invitationId: CreationOptional<number | null>;
  declare loginRoleKey: CreationOptional<LoginRoleKey | null>;
  declare passcodeLookup: string;
  declare passcodeEnc: Buffer;
  declare qrVersion: CreationOptional<number>;
  declare blacklistEntryId: CreationOptional<number | null>;
  declare emergencyContactName: CreationOptional<string | null>;
  declare emergencyContactMobile: CreationOptional<string | null>;
  declare address: CreationOptional<string | null>;
  declare notes: CreationOptional<string | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const time = () => ({ type: DataTypes.TIME, allowNull: true, defaultValue: null });
    SocietyStaff.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        employeeCode: str(20),
        name: { type: DataTypes.STRING(120), allowNull: false },
        mobile: { type: DataTypes.CHAR(10), allowNull: false },
        gender: str(12),
        dateOfBirth: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        photoFileId: fkColumn(true),
        category: { type: DataTypes.STRING(30), allowNull: false },
        designation: str(60),
        employerType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'SOCIETY' },
        vendorId: fkColumn(true),
        agencyStaffRef: str(40),
        joiningDate: { type: DataTypes.DATEONLY, allowNull: false },
        exitDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        exitReason: str(20),
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'ACTIVE' },
        statusReason: str(300),
        defaultShiftName: str(40),
        defaultShiftStart: time(),
        defaultShiftEnd: time(),
        weeklyOffMask: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        verificationStatus: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'NOT_SUBMITTED' },
        userId: fkColumn(true),
        invitationId: fkColumn(true),
        loginRoleKey: str(30),
        passcodeLookup: { type: DataTypes.CHAR(64), allowNull: false },
        passcodeEnc: { type: DataTypes.BLOB, allowNull: false },
        qrVersion: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        blacklistEntryId: fkColumn(true),
        emergencyContactName: str(120),
        emergencyContactMobile: { type: DataTypes.CHAR(10), allowNull: true, defaultValue: null },
        address: str(300),
        notes: str(500),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'society_staff', paranoid: true },
    );
  }
}
