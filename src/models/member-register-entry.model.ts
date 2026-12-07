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
  CessationReason,
  MemberClass,
  MemberEntrySource,
  MemberEntryStatus,
} from '../modules/documents/documents.constants';

/** Module 23 section 7.4: one member of one flat in the statutory register (Form I style). Never deleted; generated keys are not attributes. Versioned. */
export class MemberRegisterEntry extends Model<
  InferAttributes<MemberRegisterEntry>,
  InferCreationAttributes<MemberRegisterEntry>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare registerNo: number;
  declare unitId: number;
  declare residentId: number;
  declare memberClass: MemberClass;
  declare memberName: string;
  declare fatherOrSpouseName: CreationOptional<string | null>;
  declare address: string;
  declare occupation: CreationOptional<string | null>;
  declare admissionDate: string;
  declare entryDate: string;
  declare admissionResolutionNo: CreationOptional<string | null>;
  declare entranceFeePaise: CreationOptional<number>;
  declare shareCertificateId: CreationOptional<number | null>;
  declare sharesHeld: CreationOptional<number>;
  declare shareNoFrom: CreationOptional<number | null>;
  declare shareNoTo: CreationOptional<number | null>;
  declare amountPaidPaise: CreationOptional<number>;
  declare status: CreationOptional<MemberEntryStatus>;
  declare ceasedOn: CreationOptional<string | null>;
  declare cessationReason: CreationOptional<CessationReason | null>;
  declare sourceType: CreationOptional<MemberEntrySource>;
  declare ownershipTransferId: CreationOptional<number | null>;
  declare notes: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    MemberRegisterEntry.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        registerNo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        unitId: fkColumn(false),
        residentId: fkColumn(false),
        memberClass: { type: DataTypes.STRING(10), allowNull: false },
        memberName: { type: DataTypes.STRING(150), allowNull: false },
        fatherOrSpouseName: opt(150),
        address: { type: DataTypes.STRING(300), allowNull: false },
        occupation: opt(100),
        admissionDate: { type: DataTypes.DATEONLY, allowNull: false },
        entryDate: { type: DataTypes.DATEONLY, allowNull: false },
        admissionResolutionNo: opt(40),
        entranceFeePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        shareCertificateId: fkColumn(true),
        sharesHeld: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        shareNoFrom: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        shareNoTo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        amountPaidPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        ceasedOn: day(),
        cessationReason: opt(15),
        sourceType: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'MANUAL' },
        ownershipTransferId: fkColumn(true),
        notes: opt(500),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'member_register_entries' },
    );
  }
}
